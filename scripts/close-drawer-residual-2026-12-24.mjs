#!/usr/bin/env node
/**
 * Close-out of the all-time «Денег в кассе» drawer counters (2026-12-24):
 * the POS never wrote cash-outs, so each store's software drawer balance
 * accumulated its whole never-recorded cash collection (up to ~2.9M ₽).
 * This posts one closing cashout per store (moment 2026-12-23 23:59,
 * expense item «Инкассация выручки», custom attribute «Точка») for the
 * current all-time net, bringing every counter to ~0. Going forward the
 * counter shows only the current day until cashiers record their hand-outs.
 *
 * Run: node --env-file=.env scripts/close-drawer-residual-2026-12-24.mjs [--dry]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const DRY = process.argv.includes('--dry');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, method, path, body) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const response = await fetch(`${MS}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json;charset=utf-8' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(attempt * 3000);
        continue;
      }
      return { status: response.status, text: await response.text() };
    } catch {
      await sleep(attempt * 3000);
    }
  }
  return { status: 0, text: 'retries exhausted' };
}

async function listAll(token, entity) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page = null;
    for (let a = 1; a <= 10; a += 1) {
      try {
        const r = await fetch(`${MS}/entity/${entity}?offset=${offset}&limit=100`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
        });
        if (r.status === 429 || r.status >= 500) {
          await sleep(a * 3000);
          continue;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status} on ${entity}`);
        page = await r.json();
        break;
      } catch {
        await sleep(a * 3000);
        if (a === 10) throw new Error(`${entity}: retries exhausted at offset ${offset}`);
      }
    }
    if (!page) throw new Error(`${entity}: retries exhausted at offset ${offset}`);
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
    await sleep(120);
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);
const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];
const MOMENT = '2026-12-23 23:59:00';

for (const { slug, token } of tenants) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);
  const stores = await listAll(token, 'retailstore');
  const names = new Map(stores.map((s) => [s.id, s.name]));
  const orgs = await listAll(token, 'organization');
  const org = orgs[0];
  const item = (await listAll(token, 'expenseitem')).find((i) => i.name === 'Инкассация выручки');
  const attr = (await listAll(token, 'cashout/metadata/attributes')).find((a) => a.name === 'Точка');
  if (!org || !item || !attr) throw new Error(`${slug}: нет organization/expenseitem/атрибута Точка`);

  const net = new Map();
  const add = (id, v) => net.set(id, (net.get(id) ?? 0) + v);
  for (const [entity, sign] of [['retaildemand', 1], ['retailsalesreturn', -1], ['cashin', 1], ['cashout', -1]]) {
    const field = entity === 'cashin' || entity === 'cashout' ? 'sum' : 'cashSum';
    for (const d of await listAll(token, entity)) {
      const id = d.retailStore?.meta?.href?.split('/').pop();
      if (id) add(id, sign * (d[field] ?? 0));
    }
  }

  const batch = [];
  for (const [id, sum] of net.entries()) {
    if (sum <= 0) continue;
    batch.push({
      storeId: id,
      storeName: names.get(id) ?? id,
      sum,
      body: {
        organization: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
        agent: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
        expenseItem: { meta: { href: `${MS}/entity/expenseitem/${item.id}`, type: 'expenseitem', mediaType: 'application/json' } },
        sum,
        moment: MOMENT,
        description: `Закрывающее изъятие остатка кассы на 23.12 — ${names.get(id) ?? id} (нормализация сверкой Лоя, 2026-12-24)`,
        attributes: [{ meta: { href: `${MS}/entity/cashout/metadata/attributes/${attr.id}`, type: 'attributemetadata', mediaType: 'application/json' }, value: names.get(id) ?? id }],
      },
    });
  }
  batch.sort((a, b) => b.sum - a.sum);
  let total = 0;
  for (const b of batch) {
    total += b.sum;
    console.log(`  ${b.storeName.slice(0, 30)} ${money(b.sum)}`);
  }
  console.log(`Итого закрывающих изъятий: ${batch.length} на ${money(total)}`);
  if (DRY) continue;

  let ok = 0;
  for (const b of batch) {
    const res = await call(token, 'POST', '/entity/cashout', b.body);
    if (res.status === 200 || res.status === 201) ok += 1;
    else console.log(`FAIL ${b.storeName}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  }
  console.log(`Записано: ${ok}/${batch.length}`);
}
console.log(DRY ? '\nDRY — ничего не изменено' : '\nГотово');
