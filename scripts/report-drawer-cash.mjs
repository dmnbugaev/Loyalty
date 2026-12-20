#!/usr/bin/env node
/**
 * Daily cash-drawer reconciliation report per retail store (read-only):
 * cash received (receipts), cash given back (returns), cash in/out documents
 * recorded in MoySklad, and the running software-side drawer estimate.
 * A store whose physical drawer count is below the estimate has unrecorded
 * cash hand-outs (изъятия) — the cause of the «в кассе не хватает N»
 * reports of 19-20.12 (the POS never closes shifts and records no cash
 * operations, while cashiers physically empty the drawer daily).
 *
 * Usage: node --env-file=.env scripts/report-drawer-cash.mjs [prohook|bunker] [days=5]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const tenant = process.argv[2] ?? 'prohook';
const days = Number(process.argv[3] ?? 5);
const tokenEnv = tenant === 'bunker' ? 'MOYSKLAD_TOKEN_BUNKER' : 'MOYSKLAD_TOKEN_PROHOOK';
const token = process.env[tokenEnv];
if (!token) throw new Error(`${tokenEnv} is not configured`);
const H = { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function list(entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await fetch(`${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`, { headers: H });
      if (response.status === 429 || response.status >= 500) {
        await sleep(attempt * 2000);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} on ${entity}`);
      page = await response.json();
      break;
    }
    rows.push(...(page.rows ?? []));
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}
const money = (v) => ((v ?? 0) / 100).toFixed(2);
const rub = (v) => Math.round((v ?? 0) / 100);

const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10) + ' 00:00:00';

const stores = await list('retailstore');
const nameById = new Map(stores.map((s) => [s.id, s.name]));

const demands = await list('retaildemand', `filter=moment>=${since}`);
const returs = await list('retailsalesreturn', `filter=moment>=${since}`);
const cashIns = await list('cashin', `filter=moment>=${since}`);
const cashOuts = await list('cashout', `filter=moment>=${since}`);

const perStore = new Map();
const day = (moment) => moment.slice(0, 10);
const key = (id, d) => `${id}|${d}`;
const acc = (map, k, field, v) => {
  const row = map.get(k) ?? { cash: 0, refund: 0, cashIn: 0, cashOut: 0 };
  row[field] += v;
  map.set(k, row);
};
for (const d of demands) {
  const id = d.retailStore?.meta?.href?.split('/').pop();
  if (id) acc(perStore, key(id, day(d.moment)), 'cash', d.cashSum ?? 0);
}
for (const r of returs) {
  const id = r.retailStore?.meta?.href?.split('/').pop();
  if (id) acc(perStore, key(id, day(r.moment)), 'refund', r.cashSum ?? 0);
}
for (const c of cashIns) {
  const id = c.retailStore?.meta?.href?.split('/').pop();
  if (id) acc(perStore, key(id, day(c.moment)), 'cashIn', c.sum ?? 0);
}
for (const c of cashOuts) {
  const id = c.retailStore?.meta?.href?.split('/').pop();
  if (id) acc(perStore, key(id, day(c.moment)), 'cashOut', c.sum ?? 0);
}

console.log(`Сеть: ${tenant}, окно: последние ${days} дн. (с ${since.slice(0, 10)})`);
console.log('Точка | день | нал по чекам | нал по возвратам | внесено | изъято | нетто в ящике за день');
let totalCashOut = 0;
for (const [k, row] of [...perStore.entries()].sort()) {
  const [id, d] = k.split('|');
  const net = row.cash - row.refund + row.cashIn - row.cashOut;
  if (row.cash === 0 && row.refund === 0 && row.cashIn === 0 && row.cashOut === 0) continue;
  totalCashOut += row.cashOut;
  console.log(
    `${(nameById.get(id) ?? id).slice(0, 26)} | ${d} | ${money(row.cash)} | ${money(row.refund)} | ${money(row.cashIn)} | ${money(row.cashOut)} | ${money(net)}`,
  );
}
console.log(`\nЗаписанных изъятий за окно: ${money(totalCashOut)} — если кассиры физически сдали выручку, а изъятий нет, программный остаток «деньги в кассе» растёт ровно на эту разницу.`);
