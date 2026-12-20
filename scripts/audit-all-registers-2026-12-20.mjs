#!/usr/bin/env node
/**
 * Full cash-register integrity audit for both MoySklad accounts, 18-20.12
 * (read-only). Per receipt it checks the invariants the drawer math relies
 * on and flags every violation:
 *   - paid (cash+card) > receipt sum  — the till recorded less than taken;
 *   - sum == 0                        — empty receipt posted;
 *   - duplicate receipt numbers within a store+day;
 *   - receipt edited post-factum by >5 min (offline sync or manual edit);
 *   - cash returns (money physically given back).
 * Prints per store/day money totals and a per-store drawer cash summary for
 * 18/19/20.12.
 *
 * Usage: node --env-file=.env scripts/audit-all-registers-2026-12-20.mjs
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const tenants = [
  { slug: 'prohook', env: 'MOYSKLAD_TOKEN_PROHOOK' },
  { slug: 'bunker', env: 'MOYSKLAD_TOKEN_BUNKER' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await fetch(
        `${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`,
        { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } },
      );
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

for (const { slug, env } of tenants) {
  const token = process.env[env];
  if (!token) {
    console.log(`[${slug}] ${env} missing — skipped`);
    continue;
  }
  console.log(`\n================ ${slug} ================`);
  const demands = await listAll(token, 'retaildemand', 'filter=moment>=2026-12-18 00:00:00;moment<=2026-12-21 00:00:00');
  const returns = await listAll(token, 'retailsalesreturn', 'filter=moment>=2026-12-18 00:00:00;moment<=2026-12-21 00:00:00');

  const issues = [];
  const dayTotals = new Map();
  const seenNumbers = new Map();

  for (const d of demands) {
    const storeId = d.retailStore?.meta?.href?.split('/').pop() ?? 'NO-STORE';
    const day = d.moment.slice(0, 10);
    const paid = (d.cashSum ?? 0) + (d.noCashSum ?? 0);
    const sum = d.sum ?? 0;
    const row = dayTotals.get(`${storeId}|${day}`) ?? { count: 0, sum: 0, cash: 0, card: 0 };
    row.count += 1;
    row.sum += sum;
    row.cash += d.cashSum ?? 0;
    row.card += d.noCashSum ?? 0;
    dayTotals.set(`${storeId}|${day}`, row);

    if (paid > sum) {
      issues.push(`ОПЛАТА БОЛЬШЕ СУММЫ: ${day} ${d.name} сумма ${money(sum)} оплачено ${money(paid)} (нал ${money(d.cashSum)} / безн ${money(d.noCashSum)})`);
    }
    if (sum === 0) {
      issues.push(`ПУСТОЙ ЧЕК: ${day} ${d.name} сумма 0`);
    }
    const numberKey = `${storeId}|${day}|${d.name}`;
    if (seenNumbers.has(numberKey)) {
      issues.push(`ДУБЛЬ НОМЕРА: ${day} ${d.name} (уже был в этот день)`);
    }
    seenNumbers.set(numberKey, true);
    const deltaMin = (new Date(d.updated) - new Date(d.moment)) / 60000;
    if (deltaMin > 5) {
      issues.push(
        `ПРАВКА +${deltaMin.toFixed(0)}м: ${day} ${d.name} сумма ${money(sum)} нал ${money(d.cashSum)} / безн ${money(d.noCashSum)}`,
      );
    }
  }

  console.log(`--- Нарушения (${issues.length}) ---`);
  for (const issue of issues) console.log(issue);
  if (issues.length === 0) console.log('чисто: оплат↔сумм, дублей, пустых чеков нет; правки >5 мин нет');

  console.log('--- Возвраты с налом (физически отданные деньги) ---');
  let cashReturns = 0;
  for (const r of returns) {
    const storeId = r.retailStore?.meta?.href?.split('/').pop() ?? 'NO-STORE';
    if ((r.cashSum ?? 0) > 0) {
      cashReturns += r.cashSum ?? 0;
      console.log(`${r.moment.slice(5, 16)} ${r.name} сумма ${money(r.sum)} НАЛ ${money(r.cashSum)}`);
    }
    void storeId;
  }
  if (cashReturns === 0) console.log('нет');

  console.log('--- Итоги по точкам и дням ---');
  const storeNames = new Map(storesStub());
  function storesStub() {
    return [];
  }
  const byStore = new Map();
  for (const [key, row] of dayTotals) {
    const [storeId, day] = key.split('|');
    const list = byStore.get(storeId) ?? [];
    list.push({ day, ...row });
    byStore.set(storeId, list);
  }
  // Fetch store names
  const storeRows = await listAll(token, 'retailstore');
  const names = new Map(storeRows.map((s) => [s.id, s.name]));
  for (const [storeId, list] of [...byStore.entries()].sort((a, b) =>
    (names.get(a[0]) ?? '').localeCompare(names.get(b[0]) ?? ''),
  )) {
    const totalCash = list.reduce((acc, r) => acc + r.cash, 0);
    const line = list
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((r) => `${r.day.slice(8)}: ${r.count}ч/нал ${money(r.cash)}`)
      .join(' | ');
    console.log(`${(names.get(storeId) ?? storeId).slice(0, 28)} → ${line} | нал за 3 дня ${money(totalCash)}`);
  }
}
