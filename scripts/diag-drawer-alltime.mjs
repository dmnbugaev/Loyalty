#!/usr/bin/env node
/**
 * 2026-12-31 tails audit: per-store "cash in drawer" per MoySklad books —
 * all-time (what the register shows when a shift opens) and the balance as
 * of end-of-day 2026-12-15 (the pre-incident unrecorded cash-outs the owner
 * must confirm before anything is written — 28.12 lesson).
 *
 * drawer = Σ closed-shift proceedsCash − Σ retaildrawercashout + Σ retaildrawercashin
 * Env: MOYSKLAD_TOKEN_PROHOOK, MOYSKLAD_TOKEN_BUNKER. Read-only.
 */
const SLUGS = ['prohook', 'bunker'];
const tokens = Object.fromEntries(SLUGS.map((s) => [s, process.env[`MOYSKLAD_TOKEN_${s.toUpperCase()}`]]));
for (const [slug, token] of Object.entries(tokens)) {
  if (!token) throw new Error(`MOYSKLAD_TOKEN_${slug.toUpperCase()} is not configured`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function list(slug, entity, filter) {
  const out = [];
  let href = `https://api.moysklad.ru/api/remap/1.2/entity/${entity}?limit=100&filter=${encodeURIComponent(filter)}`;
  while (href) {
    await sleep(350);
    let response = await fetch(href, { headers: { Authorization: `Bearer ${tokens[slug]}` } });
    for (let attempt = 1; (response.status === 429 || response.status >= 500) && attempt <= 6; attempt += 1) {
      await sleep(attempt * 2000);
      response = await fetch(href, { headers: { Authorization: `Bearer ${tokens[slug]}` } });
    }
    if (!response.ok) throw new Error(`${slug} ${entity} -> HTTP ${response.status}`);
    const data = await response.json();
    out.push(...(data.rows ?? []));
    href = data.meta?.nextHref ?? null;
  }
  return out;
}

const idOf = (href) => href?.split('/').pop();
const dayOf = (moment) => (moment ? moment.slice(0, 10) : null);

(async () => {
  for (const slug of SLUGS) {
    const stores = await list(slug, 'retailstore', '');
    const names = new Map(stores.map((s) => [s.id, s.name ?? s.id]));
    const acc = new Map();
    const storeOf = (id) => {
      if (!acc.has(id)) acc.set(id, { proceeds: 0, proceedsPre: 0, out: 0, outPre: 0, in: 0, inPre: 0, payout: 0, payoutPre: 0, shifts: 0 });
      return acc.get(id);
    };

    // Drawer operations carry no retailStore of their own — the store is
    // whatever retail shift they are bound to (MS support guidance, 29.12).
    const shiftStore = new Map();
    for (const shift of await list(slug, 'retailshift', '')) {
      const storeId = idOf(shift.retailStore?.meta?.href);
      if (storeId) shiftStore.set(shift.id, storeId);
      if (!shift.closeDate || shift.proceedsCash === undefined) continue;
      const a = storeOf(storeId);
      a.shifts += 1;
      a.proceeds += Math.round(Number(shift.proceedsCash));
      if (dayOf(shift.moment) <= '2026-12-15') a.proceedsPre += Math.round(Number(shift.proceedsCash));
    }
    for (const op of await list(slug, 'retaildrawercashout', '')) {
      const storeId = shiftStore.get(idOf(op.retailShift?.meta?.href) ?? '');
      if (!storeId) continue;
      const a = storeOf(storeId);
      const sum = Math.round(Number(op.sum ?? 0));
      a.out += sum;
      if (dayOf(op.moment) <= '2026-12-15') a.outPre += sum;
    }
    for (const op of await list(slug, 'retaildrawercashin', '')) {
      const storeId = shiftStore.get(idOf(op.retailShift?.meta?.href) ?? '');
      if (!storeId) continue;
      const a = storeOf(storeId);
      const sum = Math.round(Number(op.sum ?? 0));
      a.in += sum;
      if (dayOf(op.moment) <= '2026-12-15') a.inPre += sum;
    }
    // Cash refunds leave the drawer too: a retail return paid in cash hands
    // money out of the register (retaildrawerpayout does not exist in the API).
    for (const ret of await list(slug, 'retailsalesreturn', '')) {
      const storeId = idOf(ret.retailStore?.meta?.href);
      if (!storeId) continue;
      const a = storeOf(storeId);
      const cash = Math.round(Number(ret.cashSum ?? 0));
      a.payout += cash;
      if (dayOf(ret.moment) <= '2026-12-15') a.payoutPre += cash;
    }

    let total = 0;
    let totalPre = 0;
    const rows = [];
    for (const [storeId, a] of acc) {
      const drawer = a.proceeds - a.out + a.in - a.payout;
      const pre = a.proceedsPre - a.outPre + a.inPre - a.payoutPre;
      total += drawer;
      totalPre += pre;
      rows.push({ store: names.get(storeId) ?? storeId, shifts: a.shifts, drawer: drawer / 100, pre1512: pre / 100, payout: a.payout / 100 });
    }
    rows.sort((x, y) => y.drawer - x.drawer);
    console.log(`\n=== ${slug}: drawer balance (books) ===`);
    for (const row of rows) {
      console.log(`${row.drawer >= 0 ? ' ' : ''}${row.drawer.toFixed(2).padStart(10)} ₽ | до 16.12 остаток ${row.pre1512.toFixed(2).padStart(10)} ₽ | выплат учтено ${row.payout.toFixed(2).padStart(10)} ₽ | ${row.store} (смен ${row.shifts})`);
    }
    console.log(`TOTAL ${slug}: drawer=${(total / 100).toFixed(2)} ₽, pre-16.12=${(totalPre / 100).toFixed(2)} ₽`);
  }
})();
