#!/usr/bin/env node
/**
 * Read-only: receipt-level drill for the stores the owner reported drifting
 * drawer totals on (20.12 chat: Тархова 39 «не хватало 413 → щас 462»,
 * Огородная −504, Строителей 15 без изменений, 50 лет октября «поправилось»).
 * Prints every receipt/return of 18-20.12 for those stores with the
 * cash/card split and the post-factum edit flag (updated >> moment).
 *
 * Usage: node --env-file=.env scripts/diag-drawer-drift-2026-12-20.mjs
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const H = {
  Authorization: `Bearer ${process.env.MOYSKLAD_TOKEN_PROHOOK}`,
  Accept: 'application/json;charset=utf-8',
};

const STORES = {
  'Тархова 39': '4a33702e',
  'Огородная 140а': '0ece7a5b',
  'Строителей 15': 'a18a0d3c',
  '50 лет октября 89': 'a2baf7f0',
};

async function pull(entity, from, to) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const response = await fetch(
      `${MS}/entity/${entity}?filter=moment>=${from};moment<=${to}&offset=${offset}&limit=100`,
      { headers: H },
    );
    if (!response.ok) throw new Error(`HTTP ${response.status} on ${entity}`);
    const page = (await response.json()).rows ?? [];
    rows.push(...page);
    if (page.length < 100) break;
    offset += 100;
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

for (const [name, prefix] of Object.entries(STORES)) {
  console.log(`===== ${name} =====`);
  const demands = await pull('retaildemand', '2026-12-18 00:00:00', '2026-12-21 00:00:00');
  const mine = demands.filter((d) => (d.retailStore?.meta?.href ?? '').includes(prefix));
  for (const d of mine.sort((a, b) => a.moment.localeCompare(b.moment))) {
    const deltaMin = (new Date(d.updated) - new Date(d.moment)) / 60000;
    const flag = deltaMin > 2 ? '  <<< ПРАВКА' : '';
    console.log(
      `${d.moment.slice(5, 16)} ${d.name} сумма ${money(d.sum)} нал ${money(d.cashSum)} / безн ${money(d.noCashSum)} upd+${deltaMin.toFixed(0)}м${flag}`,
    );
  }
  const returns = await pull('retailsalesreturn', '2026-12-18 00:00:00', '2026-12-21 00:00:00');
  const mineReturns = returns.filter((r) => (r.retailStore?.meta?.href ?? '').includes(prefix));
  for (const r of mineReturns) {
    console.log(
      `ВОЗВРАТ ${r.moment.slice(5, 16)} ${r.name} сумма ${money(r.sum)} нал ${money(r.cashSum)} / безн ${money(r.noCashSum)}`,
    );
  }
}
