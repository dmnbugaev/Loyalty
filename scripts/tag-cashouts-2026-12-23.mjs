#!/usr/bin/env node
/**
 * Follow-up for fix-registers-2026-12-23.mjs: MoySklad cashout has no
 * retailStore field, so the just-posted изъятия carry no store. This tags
 * each week cashout (description «Изъятие выручки (сверка касс Лоя…)»)
 * with the custom attribute «Точка» (link → retailstore) derived from the
 * (storeId, day, sum) ledger recomputation — same deterministic order the
 * poster used.
 *
 * Run: node --env-file=.env scripts/tag-cashouts-2026-12-23.mjs [--dry]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const DRY = process.argv.includes('--dry');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, method, path, body) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(`${MS}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json;charset=utf-8' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    return { status: response.status, text: await response.text() };
  }
  return { status: 0, text: 'retries exhausted' };
}

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { status, text } = await call(token, 'GET', `/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`);
    if (status !== 200) throw new Error(`HTTP ${status} on ${entity}`);
    const page = JSON.parse(text);
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);
const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];

for (const { slug, token } of tenants) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);
  const attrs = await listAll(token, 'cashout/metadata/attributes');
  const attr = attrs.find((a) => a.name === 'Точка');
  if (!attr) throw new Error(`${slug}: нет атрибута «Точка»`);

  const stores = await listAll(token, 'retailstore');
  const names = new Map(stores.map((s) => [s.id, s.name]));

  const FROM = '2026-12-16 00:00:00';
  const TO = '2026-12-24 00:00:00';
  const demands = await listAll(token, 'retaildemand', `filter=moment>=${FROM};moment<=${TO}`);
  const returns = await listAll(token, 'retailsalesreturn', `filter=moment>=${FROM};moment<=${TO}`);
  const cashIns = await listAll(token, 'cashin', `filter=moment>=${FROM};moment<=${TO}`);

  // Desired (storeId, day, sum) triplets — same deterministic sorted order as the poster.
  const net = new Map();
  const add = (id, day, v) => net.set(`${id}|${day}`, (net.get(`${id}|${day}`) ?? 0) + v);
  for (const d of demands) {
    const id = d.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, d.moment.slice(0, 10), d.cashSum ?? 0);
  }
  for (const r of returns) {
    const id = r.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, r.moment.slice(0, 10), -(r.cashSum ?? 0));
  }
  for (const c of cashIns) {
    const id = c.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, c.moment.slice(0, 10), c.sum ?? 0);
  }
  const triplets = [...net.entries()]
    .filter(([, sum]) => sum > 0)
    .sort()
    .map(([key, sum]) => {
      const [storeId, day] = key.split('|');
      return { storeId, day, sum };
    });

  const cashouts = await listAll(token, 'cashout', `filter=moment>=${FROM};moment<=${TO}`);
  const mine = cashouts
    .filter((c) => (c.description ?? '').includes('сверка касс Лоя'))
    .sort((a, b) => Number(a.name) - Number(b.name));
  console.log(`целевых cashout: ${mine.length}, триплетов: ${triplets.length}`);
  if (mine.length !== triplets.length) {
    console.log('КОЛИЧЕСТВА РАСХОДЯТСЯ — проставление остановлено, сверь вручную');
    continue;
  }

  let ok = 0;
  let fail = 0;
  // strict positional zip first, leftovers matched by same-day nearest sum
  const used = new Array(triplets.length).fill(false);
  const pairs = new Map();
  for (let i = 0; i < mine.length; i += 1) {
    const t = triplets[i];
    const doc = mine[i];
    if (t && doc.moment.slice(0, 10) === t.day && doc.sum === t.sum) {
      used[i] = true;
      pairs.set(doc.id, t);
    }
  }
  for (const doc of mine) {
    if (pairs.has(doc.id)) continue;
    const day = doc.moment.slice(0, 10);
    let best = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < triplets.length; i += 1) {
      if (used[i]) continue;
      const t = triplets[i];
      if (t.day !== day) continue;
      const diff = Math.abs(t.sum - doc.sum);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = i;
      }
    }
    if (best >= 0 && bestDiff <= 200000) {
      used[best] = true;
      pairs.set(doc.id, triplets[best]);
    }
  }
  for (const doc of mine) {
    const t = pairs.get(doc.id);
    if (!t) {
      console.log(`БЕЗ ПАРЫ ${doc.name}: ${doc.moment.slice(0, 10)}/${money(doc.sum)} — пропуск`);
      fail += 1;
      continue;
    }
    const storeName = names.get(t.storeId) ?? t.storeId;
    const body = {
      description: `Изъятие выручки — ${storeName} ${t.day.slice(5)} (сверка касс Лоя, 2026-12-23)`,
      attributes: [{ meta: { href: `${MS}/entity/cashout/metadata/attributes/${attr.id}`, type: 'attributemetadata', mediaType: 'application/json' }, value: storeName }],
    };
    if (DRY) {
      ok += 1;
      continue;
    }
    const res = await call(token, 'PUT', `/entity/cashout/${doc.id}`, body);
    if (res.status === 200) ok += 1;
    else {
      fail += 1;
      if (fail <= 3) console.log(`PUT ${doc.name}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    }
  }
  console.log(`проставлено: ${ok}, ошибок: ${fail}${DRY ? ' (dry)' : ''}`);
}
console.log(DRY ? '\nDRY RUN — ничего не изменено' : '\nГотово');
