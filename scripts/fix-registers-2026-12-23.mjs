#!/usr/bin/env node
/**
 * Prod fix, 2026-12-23 (confirmed by the owner):
 *  1. delete the 4 zero-sum empty receipts found by the weekly audit;
 *  2. record the missing cash-outs (изъятия) per store/day for 2026-12-16
 *     .. 2026-12-23 as cashout documents, amount = day net cash
 *     (cash receipts − cash returns + cash ins). The POS never writes cash
 *     operations while cashiers physically empty the drawer daily, so the
 *     software drawer balance grows forever; this books the week so future
 *     physical counts reconcile.
 *
 * Run: node --env-file=.env scripts/fix-registers-2026-12-23.mjs [--dry]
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
    const text = await response.text();
    return { status: response.status, text };
  }
  return { status: 0, text: 'retries exhausted' };
}

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { status, text } = await call(token, 'GET', `/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`);
    if (status !== 200) throw new Error(`HTTP ${status} on ${entity}: ${text.slice(0, 200)}`);
    const page = JSON.parse(text);
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

const EMPTY_RECEIPTS = {
  prohook: ['007e70d5-f91a-11f1-0a80-089f0006f2eb', '9c60bd9f-f926-11f1-0a80-05100009e98a'],
  bunker: ['b211a940-fb96-11f1-0a80-0f540037603f', 'd5376483-fbd1-11f1-0a80-0539004a6e95'],
};

const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];

for (const { slug, token } of tenants) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);

  // 1. empty receipts
  for (const id of EMPTY_RECEIPTS[slug] ?? []) {
    const { status, text } = await call(token, 'GET', `/entity/retaildemand/${id}`);
    if (status !== 200) {
      console.log(`ПУСТОЙ ЧЕК ${id}: недоступен (HTTP ${status}) — пропущен`);
      continue;
    }
    const d = JSON.parse(text);
    if ((d.sum ?? 0) !== 0) {
      console.log(`ПУСТОЙ ЧЕК ${id} (${d.name}): сумма уже не 0 (${money(d.sum)}) — НЕ удаляю`);
      continue;
    }
    if (DRY) {
      console.log(`ПУСТОЙ ЧЕК ${d.name} ${d.moment.slice(0, 16)} сумма 0 — DELETE (dry)`);
      continue;
    }
    const del = await call(token, 'DELETE', `/entity/retaildemand/${id}`);
    console.log(`ПУСТОЙ ЧЕК ${d.name} ${d.moment.slice(0, 16)} — удалён (HTTP ${del.status})`);
  }

  // 2. cash-outs per store/day = net cash
  const stores = await listAll(token, 'retailstore');
  const orgs = await listAll(token, 'organization');
  const org = orgs[0];
  if (!org) throw new Error(`${slug}: нет организации`);
  const expenseItems = await listAll(token, 'expenseitem');
  const item = expenseItems.find((i) => i.name === 'Инкассация выручки');
  if (!item) throw new Error(`${slug}: нет статьи «Инкассация выручки»`);

  const FROM = '2026-12-16 00:00:00';
  const TO = '2026-12-24 00:00:00';
  const demands = await listAll(token, 'retaildemand', `filter=moment>=${FROM};moment<=${TO}`);
  const returns = await listAll(token, 'retailsalesreturn', `filter=moment>=${FROM};moment<=${TO}`);
  const cashIns = await listAll(token, 'cashin', `filter=moment>=${FROM};moment<=${TO}`);
  const cashOuts = await listAll(token, 'cashout', `filter=moment>=${FROM};moment<=${TO}`);

  const net = new Map(); // storeId|day -> kopecks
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
  for (const c of cashOuts) {
    const id = c.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, c.moment.slice(0, 10), -(c.sum ?? 0));
  }

  const names = new Map(stores.map((s) => [s.id, s.name]));
  const batch = [];
  let total = 0;
  for (const [key, sum] of [...net.entries()].sort()) {
    if (sum <= 0) continue;
    const [storeId, day] = key.split('|');
    total += sum;
    batch.push({
      organization: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
      agent: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
      expenseItem: { meta: { href: `${MS}/entity/expenseitem/${item.id}`, type: 'expenseitem', mediaType: 'application/json' } },
      retailStore: { meta: { href: `${MS}/entity/retailstore/${storeId}`, type: 'retailstore', mediaType: 'application/json' } },
      sum,
      moment: `${day} 23:59:00`,
      description: 'Изъятие выручки (сверка касс Лоя, 2026-12-23)',
    });
  }
  console.log(`К записе изъятий: ${batch.length} док., всего ${money(total)}`);
  for (const doc of batch) {
    const name = names.get(doc.retailStore.meta.href.split('/').pop());
    console.log(`  ${doc.moment.slice(0, 10)} ${name.slice(0, 28)} ${money(doc.sum)}`);
  }
  if (DRY) continue;

  for (let i = 0; i < batch.length; i += 100) {
    const chunk = batch.slice(i, i + 100);
    const res = await call(token, 'POST', '/entity/cashout', chunk);
    if (res.status !== 200 && res.status !== 201) {
      console.log(`POST cashout chunk ${i}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
      continue;
    }
    const created = JSON.parse(res.text);
    console.log(`Записано изъятий: ${i}..${i + chunk.length - 1} (HTTP ${res.status})`);
  }
}
console.log(DRY ? '\nDRY RUN — ничего не изменено' : '\nГотово');
