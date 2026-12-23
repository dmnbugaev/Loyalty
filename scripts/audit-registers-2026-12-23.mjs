#!/usr/bin/env node
/**
 * Full cash-register integrity audit for both MoySklad accounts for the last
 * week, 2026-12-16 .. 2026-12-23 (read-only). Per receipt it checks:
 *   - paid (cash+card) > receipt sum;
 *   - sum == 0 (empty receipt);
 *   - duplicate receipt numbers within a store+day;
 *   - receipt edited post-factum by >5 min;
 *   - cash returns (money physically given back);
 * and reports recorded cash in/out (внесения/изъятия) per store/day.
 *
 * Usage: node --env-file=.env scripts/audit-registers-2026-12-23.mjs
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const FROM = '2026-12-16 00:00:00';
const TO = '2026-12-24 00:00:00';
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
    offset += page.meta?.limit ?? 100;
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
  console.log(`\n================ ${slug} (${FROM.slice(0, 10)} .. ${TO.slice(0, 10)}) ================`);
  const storeRows = await listAll(token, 'retailstore');
  const names = new Map(storeRows.map((s) => [s.id, s.name]));

  const demands = await listAll(token, 'retaildemand', `filter=moment>=${FROM};moment<=${TO}`);
  const returns = await listAll(token, 'retailsalesreturn', `filter=moment>=${FROM};moment<=${TO}`);
  const cashIns = await listAll(token, 'cashin', `filter=moment>=${FROM};moment<=${TO}`);
  const cashOuts = await listAll(token, 'cashout', `filter=moment>=${FROM};moment<=${TO}`);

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
      issues.push(`ПРАВКА +${deltaMin.toFixed(0)}м: ${day} ${d.name} сумма ${money(sum)} нал ${money(d.cashSum)} / безн ${money(d.noCashSum)}`);
    }
  }

  console.log(`Чеков: ${demands.length}, возвратов: ${returns.length}, внесений: ${cashIns.length}, изъятий: ${cashOuts.length}`);

  console.log(`--- Нарушения (${issues.length}) ---`);
  for (const issue of issues) console.log(issue);
  if (issues.length === 0) console.log('чисто: оплат↔сумм, дублей, пустых чеков нет; правки >5 мин нет');

  console.log('--- Возвраты с налом ---');
  let cashReturns = 0;
  for (const r of returns) {
    if ((r.cashSum ?? 0) > 0) {
      cashReturns += r.cashSum ?? 0;
      const sid = r.retailStore?.meta?.href?.split('/').pop();
      console.log(`${r.moment.slice(5, 16)} ${(names.get(sid) ?? sid ?? '?').slice(0, 20)} ${r.name} сумма ${money(r.sum)} НАЛ ${money(r.cashSum)}`);
    }
  }
  if (cashReturns === 0) console.log('нет');

  console.log('--- Кассовые операции (внесения/изъятия) ---');
  const cashOps = new Map();
  for (const c of cashIns) {
    const sid = c.retailStore?.meta?.href?.split('/').pop() ?? '?';
    const k = `${sid}|${c.moment.slice(0, 10)}`;
    const row = cashOps.get(k) ?? { in: 0, out: 0, n: 0 };
    row.in += c.sum ?? 0;
    row.n += 1;
    cashOps.set(k, row);
  }
  for (const c of cashOuts) {
    const sid = c.retailStore?.meta?.href?.split('/').pop() ?? '?';
    const k = `${sid}|${c.moment.slice(0, 10)}`;
    const row = cashOps.get(k) ?? { in: 0, out: 0, n: 0 };
    row.out += c.sum ?? 0;
    row.n += 1;
    cashOps.set(k, row);
  }
  if (cashOps.size === 0) console.log('нет ни одного внесения/изъятия за неделю');
  let totalOut = 0;
  for (const [k, row] of [...cashOps.entries()].sort()) {
    const [sid, day] = k.split('|');
    totalOut += row.out;
    console.log(`${day} ${(names.get(sid) ?? sid).slice(0, 26)} внесено ${money(row.in)} изъято ${money(row.out)} (${row.n} оп.)`);
  }
  console.log(`Всего изъятий за неделю: ${money(totalOut)}`);

  console.log('--- Итоги по точкам и дням ---');
  const byStore = new Map();
  for (const [key, row] of dayTotals) {
    const [storeId, day] = key.split('|');
    (byStore.get(storeId) ?? byStore.set(storeId, []).get(storeId)).push({ day, ...row });
  }
  for (const [storeId, list] of [...byStore.entries()].sort((a, b) =>
    (names.get(a[0]) ?? '').localeCompare(names.get(b[0]) ?? ''),
  )) {
    const totalCash = list.reduce((acc, r) => acc + r.cash, 0);
    const line = list
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((r) => `${r.day.slice(5)}: ${r.count}ч/нал ${money(r.cash)}`)
      .join(' | ');
    console.log(`${(names.get(storeId) ?? storeId).slice(0, 28)} → ${line} | нал за неделю ${money(totalCash)}`);
  }
}
