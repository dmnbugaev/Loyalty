#!/usr/bin/env node
/**
 * Read-only diagnostics for the cash-register complaints of 17-19.12.2026
 * (Telegram chat with the owner):
 *  - Stroiteley: software drawer total 65,386 vs physically counted 64,986 (400 gap)
 *  - Telmana 29 / Ogorodnaya / 50 let Oktyabrya: totals "did not change since yesterday,
 *    after the POS updated"
 *
 * Pulls, per tenant, for 16-20.12: retail stores, receipts, returns, shifts
 * (with opening/closing cash and cash in/out) and prints the drawer math the
 * MoySklad POS shows. Sequential requests only (MS rate limits).
 *
 * Usage: node --env-file=.env scripts/diag-cash-registers-2026-12-20.mjs
 */
const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };
const FROM = '2026-12-16 00:00:00';
const TO = '2026-12-21 00:00:00';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function msFetch(slug, path) {
  const token = process.env[slugTokenEnv[slug]];
  if (!token) throw new Error(`${slugTokenEnv[slug]} is not configured`);
  const url = `${MS_BASE}${path}`;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MS GET ${path} -> HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return response.json();
  }
  throw new Error(`MS GET ${path} -> retries exhausted`);
}

async function listAll(slug, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const page = await msFetch(slug, `/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`);
    rows.push(...(page.rows ?? []));
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => (v === undefined || v === null ? '·' : (v / 100).toFixed(2));

function metaId(row, key) {
  const meta = row?.[key]?.meta;
  return meta ? `${meta.type}:${meta.href.split('/').pop()}` : null;
}

async function diagTenant(slug) {
  console.log(`\n===== ${slug} =====`);
  const stores = await listAll(slug, 'retailstore');
  const storeById = new Map();
  for (const s of stores) {
    storeById.set(s.id, s.name);
  }
  console.log('Retail stores:', stores.map((s) => `${s.name}${s.archived ? ' [arch]' : ''} (${s.id.slice(0, 8)})`).join('; '));

  const filter = `filter=moment>=${FROM};moment<=${TO}`;

  const demands = await listAll(slug, 'retaildemand', `${filter}&expand=retailShift`);
  console.log(`\nReceipts 16-20.12: ${demands.length}`);
  const byStore = new Map();
  for (const d of demands) {
    const storeName = storeById.get(metaId(d, 'retailStore')?.split(':')[1] ?? '') ?? metaId(d, 'retailStore') ?? '?';
    const key = `${storeName} @ ${d.moment.slice(0, 10)}`;
    const agg = byStore.get(key) ?? { count: 0, cash: 0, card: 0, total: 0, sentFromPos: 0, sourceApps: new Map() };
    agg.count += 1;
    agg.cash += d.cashSum ?? 0;
    agg.card += d.noCashSum ?? 0;
    agg.total += d.sum ?? 0;
    if (d.applicable !== false) agg.sentFromPos += 1;
    const app = d.attributes?.find?.((a) => a.name === 'Источник')?.value?.name ?? null;
    if (app) agg.sourceApps.set(app, (agg.sourceApps.get(app) ?? 0) + 1);
    byStore.set(key, agg);
  }
  for (const key of [...byStore.keys()].sort()) {
    const a = byStore.get(key);
    console.log(`  ${key}: ${a.count} чек(ов), итого ${money(a.total)} | нал ${money(a.cash)} / безнал ${money(a.card)}`);
  }

  const returns = await listAll(slug, 'retailsalesreturn', `${filter}&expand=retailShift`);
  console.log(`\nReturns 16-20.12: ${returns.length}`);
  const byStoreRet = new Map();
  for (const r of returns) {
    const storeName = storeById.get(metaId(r, 'retailStore')?.split(':')[1] ?? '') ?? '?';
    const key = `${storeName} @ ${r.moment.slice(0, 10)}`;
    const agg = byStoreRet.get(key) ?? { count: 0, cash: 0, total: 0 };
    agg.count += 1;
    agg.cash += r.cashSum ?? 0;
    agg.total += r.sum ?? 0;
    byStoreRet.set(key, agg);
  }
  for (const key of [...byStoreRet.keys()].sort()) {
    const a = byStoreRet.get(key);
    console.log(`  ${key}: ${a.count} возврат(ов), итого ${money(a.total)} | нал ${money(a.cash)}`);
  }

  // Drawer math: per shift, MoySklad POS shows
  // openingCash + cash receipts - cash returns + cashin - cashout.
  const cashIns = await listAll(slug, 'cashin', filter);
  const cashOuts = await listAll(slug, 'cashout', filter);
  console.log(`\nCash in/out 16-20.12: ${cashIns.length} / ${cashOuts.length}`);
  for (const c of cashIns) console.log(`  cashin ${c.moment.slice(0, 16)} ${money(c.sum)} ${c.name ?? ''}`);
  for (const c of cashOuts) console.log(`  cashout ${c.moment.slice(0, 16)} ${money(c.sum)} ${c.name ?? ''}`);

  const shifts = await listAll(slug, 'retailshift', `filter=moment>=${FROM}`);
  console.log(`\nShifts opened since 16.12: ${shifts.length}`);
  const cashByStore = new Map();
  for (const c of cashIns) {
    const store = c.retailStore?.meta?.href?.split('/').pop();
    cashByStore.set(store, (cashByStore.get(store) ?? 0) + (c.sum ?? 0));
  }
  for (const c of cashOuts) {
    const store = c.retailStore?.meta?.href?.split('/').pop();
    cashByStore.set(store, (cashByStore.get(store) ?? 0) - (c.sum ?? 0));
  }
  for (const s of shifts) {
    const retailStoreId = s.retailStore?.meta?.href?.split('/').pop() ?? '?';
    const storeName = storeById.get(retailStoreId) ?? `?(${retailStoreId.slice(0, 8)})`;
    const closed = s.closed === true;
    const lastMoney = money(cashByStore.get(retailStoreId) ?? 0);
    console.log(
      `  ${storeName} | смена ${s.moment.slice(0, 10)} ${s.moment.slice(11, 16)} ${closed ? 'ЗАКРЫТА' : 'ОТКРЫТА'} ` +
        `| нач. ${money(s.amount)} суммЧеков ${money(s.demandSum ?? 0)} возвр ${money(s.returnSum ?? 0)} | внос/изъят нетто ${lastMoney}`,
    );
  }
}

for (const slug of Object.keys(slugTokenEnv)) {
  try {
    await diagTenant(slug);
  } catch (error) {
    console.error(`[${slug}] DIAG ERROR: ${error.message}`);
  }
}
