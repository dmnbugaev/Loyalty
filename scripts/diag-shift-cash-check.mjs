#!/usr/bin/env node
/**
 * 2026-12-31 check: does the register's "cash in drawer" counter reflect the
 * payment-split fix? The counter is built from closed-shift proceedsCash —
 * this compares each shift's proceedsCash (16-17.12, ProHook) with the sum
 * of cashSum over its receipts AFTER the fix. match ⇒ MoySklad recomputed
 * the shift; stale ⇒ the counter still carries the phantom cash.
 * Env: MOYSKLAD_TOKEN_PROHOOK. Read-only.
 */
const tok = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!tok) throw new Error('MOYSKLAD_TOKEN_PROHOOK is not configured');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const H = { Authorization: `Bearer ${tok}` };

async function list(entity, filter) {
  const out = [];
  let href = `https://api.moysklad.ru/api/remap/1.2/entity/${entity}?limit=100&filter=${encodeURIComponent(filter)}`;
  while (href) {
    await sleep(350);
    const response = await fetch(href, { headers: H });
    if (!response.ok) throw new Error(`${entity} -> HTTP ${response.status}`);
    const data = await response.json();
    out.push(...(data.rows ?? []));
    href = data.meta?.nextHref ?? null;
  }
  return out;
}

const idOf = (href) => href?.split('/').pop();

(async () => {
  const shifts = await list('retailshift', 'moment>=2026-12-16 00:00:00;moment<=2026-12-17 23:59:59');
  console.log('shifts 16-17.12:', shifts.length);
  const receipts = await list('retaildemand', 'moment>=2026-12-16 00:00:00;moment<=2026-12-17 23:59:59');
  console.log('receipts 16-17.12:', receipts.length);

  const shiftIds = new Set(shifts.map((s) => s.id));
  const byShift = new Map();
  for (const r of receipts) {
    const sid = idOf(r.retailShift?.meta?.href);
    if (!sid || !shiftIds.has(sid)) continue;
    const acc = byShift.get(sid) ?? { cash: 0, n: 0 };
    acc.cash += Math.round(Number(r.cashSum ?? 0));
    acc.n += 1;
    byShift.set(sid, acc);
  }

  let checked = 0;
  let match = 0;
  let stale = 0;
  const staleList = [];
  for (const s of shifts) {
    const acc = byShift.get(s.id);
    if (!acc || !s.closeDate || s.proceedsCash === undefined) continue;
    checked += 1;
    const diff = Math.round(Number(s.proceedsCash)) - acc.cash;
    if (Math.abs(diff) <= 1) match += 1;
    else {
      stale += 1;
      staleList.push({ shift: s.name, store: idOf(s.retailStore?.meta?.href), proceedsCash: s.proceedsCash / 100, receiptsCash: acc.cash / 100, diff: diff / 100, receipts: acc.n });
    }
  }
  console.log(JSON.stringify({ checked, match, stale }));
  for (const row of staleList.slice(0, 15)) console.log('STALE', JSON.stringify(row));
})();
