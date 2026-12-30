#!/usr/bin/env node
/**
 * Cash-register receipt integrity audit for both MoySklad accounts over a
 * parameterized window (read-only). Per receipt it checks:
 *   - paid (cash+card) > receipt sum;
 *   - sum == 0 (empty receipt);
 *   - duplicate receipt numbers within a store+day;
 *   - receipt edited post-factum by >5 min;
 * and reports cash returns and recorded drawer cash-outs per store/day
 * (retaildrawercashout/in are shift-bound — what the POS counter listens to).
 *
 * Usage: node --env-file=.env scripts/diag-registers-window.mjs [FROM] [TO]
 *   defaults: FROM = today-7, TO = today+1 (MSK calendar days)
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';

const dateArg = (raw) => (/^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : null);
const shift = (days) => {
  const d = new Date(Date.now() + days * 86_400_000);
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(d);
};
const FROM = dateArg(process.argv[2] ?? '') ?? shift(-7);
const TO = dateArg(process.argv[3] ?? '') ?? shift(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await fetch(
        `${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&filter=${filter}` : ''}`,
        { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } },
      );
      if (response.status === 429 || response.status >= 500 || response.status === 412 || response.status === 408) {
        await sleep(attempt * 2000);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} on ${entity}`);
      page = await response.json();
      break;
    }
    if (!page) {
      throw new Error(`${entity}: retries exhausted at offset ${offset} (rate limited)`);
    }
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
    await sleep(350);
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);
const enc = encodeURIComponent(`moment>=${FROM} 00:00:00;moment<${TO} 00:00:00`);

for (const { slug, env } of [
  { slug: 'prohook', env: 'MOYSKLAD_TOKEN_PROHOOK' },
  { slug: 'bunker', env: 'MOYSKLAD_TOKEN_BUNKER' },
]) {
  const token = process.env[env];
  if (!token) {
    console.log(`[${slug}] ${env} missing — skipped`);
    continue;
  }
  console.log(`\n================ ${slug} (${FROM} .. ${TO}) ================`);
  const storeRows = await listAll(token, 'retailstore');
  const names = new Map(storeRows.map((s) => [s.id, s.name]));

  const demands = await listAll(token, 'retaildemand', enc);
  const returns = await listAll(token, 'retailsalesreturn', enc);
  const shifts = await listAll(token, 'retailshift', enc);
  const drawerOuts = await listAll(token, 'retaildrawercashout', enc);
  const drawerIns = await listAll(token, 'retaildrawercashin', enc);
  // Drawer ops carry no retailStore — resolve it through their retail shift.
  const shiftStore = new Map(
    shifts.map((s) => [s.id, s.retailStore?.meta?.href?.split('/').pop() ?? '?']),
  );

  const issues = [];
  const seenNumbers = new Map();
  const storeTotals = new Map();

  for (const d of demands) {
    const storeId = d.retailStore?.meta?.href?.split('/').pop() ?? 'NO-STORE';
    const day = d.moment.slice(0, 10);
    const paid = (d.cashSum ?? 0) + (d.noCashSum ?? 0);
    const sum = d.sum ?? 0;
    const row = storeTotals.get(`${storeId}|${day}`) ?? { count: 0, cash: 0, card: 0 };
    row.count += 1;
    row.cash += d.cashSum ?? 0;
    row.card += d.noCashSum ?? 0;
    storeTotals.set(`${storeId}|${day}`, row);

    if (paid > sum) {
      issues.push(`ОПЛАТА БОЛЬШЕ СУММЫ: ${day} ${d.name} сумма ${money(sum)} оплачено ${money(paid)} (нал ${money(d.cashSum)} / безн ${money(d.noCashSum)})`);
    }
    if (sum === 0) {
      issues.push(`ПУСТОЙ ЧЕК: ${day} ${d.name}`);
    }
    const numberKey = `${storeId}|${day}|${d.name}`;
    if (seenNumbers.has(numberKey)) {
      issues.push(`ДУБЛЬ НОМЕРА: ${day} ${d.name} (уже был в этот день)`);
    }
    seenNumbers.set(numberKey, true);
    if (d.updated && d.moment) {
      const deltaMin = (new Date(d.updated) - new Date(d.moment)) / 60000;
      if (deltaMin > 5) {
        issues.push(`ПРАВКА +${deltaMin.toFixed(0)}м: ${day} ${d.name} сумма ${money(sum)} нал ${money(d.cashSum)} / безн ${money(d.noCashSum)}`);
      }
    }
  }

  console.log(`Чеков: ${demands.length}, возвратов: ${returns.length}, изъятий смен: ${drawerOuts.length}, внесений смен: ${drawerIns.length}`);
  console.log(`--- Нарушения (${issues.length}) ---`);
  for (const issue of issues.slice(0, 80)) console.log(issue);
  if (issues.length === 0) console.log('чисто: оплат↔сумм, дублей, пустых чеков нет; правки >5 мин нет');

  console.log('--- Возвраты с налом ---');
  let cashReturns = 0;
  for (const r of returns) {
    if ((r.cashSum ?? 0) > 0) {
      cashReturns += r.cashSum ?? 0;
      const sid = r.retailStore?.meta?.href?.split('/').pop();
      console.log(`${r.moment.slice(5, 16)} ${(names.get(sid) ?? '?').slice(0, 20)} ${r.name} сумма ${money(r.sum)} НАЛ ${money(r.cashSum)}`);
    }
  }
  if (cashReturns === 0) console.log('нет');
  else console.log(`Итого нал-возвраты: ${money(cashReturns)} ₽`);

  console.log('--- Изъятия смен по точкам/дням ---');
  const ops = new Map();
  const opStoreId = (op) => {
    const sid = op.retailShift?.meta?.href?.split('/').pop();
    return (sid && shiftStore.get(sid)) ?? '?';
  };
  for (const op of drawerIns) {
    const k = `${opStoreId(op)}|${op.moment.slice(0, 10)}`;
    const row = ops.get(k) ?? { in: 0, out: 0 };
    row.in += op.sum ?? 0;
    ops.set(k, row);
  }
  for (const op of drawerOuts) {
    const k = `${opStoreId(op)}|${op.moment.slice(0, 10)}`;
    const row = ops.get(k) ?? { in: 0, out: 0 };
    row.out += op.sum ?? 0;
    ops.set(k, row);
  }
  if (ops.size === 0) console.log('нет изъятий/внесений смен за окно');
  for (const [k, row] of [...ops.entries()].sort()) {
    const [sid, day] = k.split('|');
    console.log(`${day} ${(names.get(sid) ?? sid).slice(0, 26)} внесено ${money(row.in)} изъято ${money(row.out)}`);
  }

  console.log('--- Нал-выручка vs изъятия по точкам ---');
  const byStore = new Map();
  for (const [key, row] of storeTotals) {
    const [storeId, day] = key.split('|');
    const acc = byStore.get(storeId) ?? { days: new Map() };
    acc.days.set(day, row);
    byStore.set(storeId, acc);
  }
  for (const [storeId, acc] of [...byStore.entries()].sort((a, b) =>
    (names.get(a[0]) ?? '').localeCompare(names.get(b[0]) ?? ''),
  )) {
    const line = [...acc.days.entries()]
      .sort()
      .map(([day, r]) => `${day.slice(5)}: ${r.count}ч/нал ${money(r.cash)}`)
      .join(' | ');
    const totalCash = [...acc.days.values()].reduce((s, r) => s + r.cash, 0);
    let storeOut = 0;
    for (const [k, row] of ops) if (k.startsWith(`${storeId}|`)) storeOut += row.out;
    console.log(`${(names.get(storeId) ?? storeId).slice(0, 28)} → ${line} | нал ${money(totalCash)} изъято ${money(storeOut)} → дельта ${money(totalCash - storeOut)}`);
  }
}
