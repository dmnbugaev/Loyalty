#!/usr/bin/env node
/**
 * 2026-12-31 diagnostics: the 2026-12-17 incident restore lifted receipt
 * sums back up (PUT discount→0), and MoySklad rebalanced the payment split
 * by pouring the difference into CASH — while the cashier had charged the
 * card. This script walks the restore plan (incident-restore-apply2.json),
 * reads the CURRENT cashSum/noCashSum of every restored retail receipt and
 * reports how much of the on-record cash is phantom (cash == lift ⇒ the
 * whole cash part came from the rebalance; the original payment was card).
 *
 * Read-only against MoySklad and the production DB.
 * Env: MOYSKLAD_TOKEN_PROHOOK, DATABASE_URL (prod).
 * Usage: node scripts/diag-phantom-cash.mjs [--plan incident-restore-apply2.json]
 */
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2/entity';
const DELAY_MS = 350;
const TOLERANCE_MINOR = 1; // kopecks
const planIdx = process.argv.indexOf('--plan');
const PLAN_PATH = planIdx > -1 ? process.argv[planIdx + 1] : 'incident-restore-apply2.json';

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!token) throw new Error('MOYSKLAD_TOKEN_PROHOOK is not configured');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function msGet(path) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(`${MS_BASE}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MS GET ${path} -> HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return response.json();
  }
  throw new Error(`MS GET ${path} -> retries exhausted`);
}

const uuidOf = (href) =>
  href ? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(href)?.[0] ?? null : null;

const plan = JSON.parse(await readFile(PLAN_PATH, 'utf8'));

/** docId -> lift (minor) for docs the restore actually rewrote. */
const lifts = new Map();
for (const doc of plan.docs) {
  if (!doc.doc.startsWith('prohook:')) continue;
  const docId = doc.doc.split('/')[1];
  const lift = (doc.positions ?? [])
    .filter((p) => p.status === 'restore')
    .reduce((acc, p) => acc + (p.toMinor - p.fromMinor), 0);
  if (lift !== 0) lifts.set(docId, lift);
}
console.log(`restore docs to inspect: ${lifts.size}, total lift ${(sum => sum/100)([...lifts.values()].reduce((a,b)=>a+b,0))} RUB`);

const rows = [];
for (const [docId, lift] of lifts) {
  await sleep(DELAY_MS);
  const receipt = await msGet(`/retaildemand/${docId}`);
  if (!receipt) {
    rows.push({ docId, lift, status: 'missing' });
    continue;
  }
  const cash = Math.round(Number(receipt.cashSum ?? 0));
  const nocash = Math.round(Number(receipt.noCashSum ?? 0));
  const sum = Math.round(Number(receipt.sum ?? 0));
  const storeMsId = uuidOf(receipt.retailStore?.meta?.href);
  rows.push({
    docId,
    name: receipt.name,
    moment: receipt.moment,
    storeMsId,
    sum,
    cash,
    nocash,
    lift,
    // cash == lift ⇒ original payment was fully cashless and MoySklad's
    // rebalance created the entire cash part; cash > lift ⇒ some real cash
    // existed too; cash < lift ⇒ part of the lift went elsewhere.
    kind:
      cash === 0 ? 'no-cash-now'
      : Math.abs(cash - lift) <= TOLERANCE_MINOR ? 'full-phantom'
      : cash > lift ? 'partial-phantom'
      : 'under-lift',
    status: 'ok',
  });
}

const sql = postgres(process.env.DATABASE_URL, { prepare: false });
const storeNames = await sql`
  select s.name, r.retail_store_ms_id
  from moysklad_retail_stores r
  join stores s on s.id = r.store_id
  join tenants t on t.id = r.tenant_id
  where t.slug = 'prohook'
`;
await sql.end();
const storeById = new Map(storeNames.map((r) => [r.retail_store_ms_id, r.name]));

const byStore = new Map();
for (const row of rows) {
  if (row.status !== 'ok') continue;
  const key = row.storeMsId ?? 'unknown';
  const acc = byStore.get(key) ?? { receipts: 0, phantomCash: 0, lift: 0, docs: [] };
  acc.receipts += 1;
  acc.lift += row.lift;
  const phantom = row.kind === 'full-phantom' ? row.cash : Math.min(row.cash, row.lift);
  acc.phantomCash += phantom;
  acc.docs.push({ docId: row.docId, name: row.name, moment: row.moment, lift: row.lift / 100, cash: row.cash / 100, nocash: row.nocash / 100, kind: row.kind });
  byStore.set(key, acc);
}

console.log('\n=== phantom cash by store ===');
let totalPhantom = 0;
for (const [msId, acc] of byStore) {
  totalPhantom += acc.phantomCash;
  console.log(`${storeById.get(msId) ?? msId}: receipts=${acc.receipts} lift=${(acc.lift / 100).toFixed(2)} phantomCash<=${(acc.phantomCash / 100).toFixed(2)} RUB`);
}
console.log(`TOTAL phantom cash (upper bound): ${(totalPhantom / 100).toFixed(2)} RUB`);

console.log('\n=== per-receipt detail ===');
for (const [msId, acc] of byStore) {
  for (const d of acc.docs) {
    console.log(`${d.moment ?? ''} ${d.name ?? d.docId} store=${storeById.get(msId) ?? msId} lift=${d.lift.toFixed(2)} cash=${d.cash.toFixed(2)} card=${d.nocash.toFixed(2)} ${d.kind}`);
  }
}

const kinds = {};
for (const row of rows) kinds[row.kind ?? row.status] = (kinds[row.kind ?? row.status] ?? 0) + 1;
console.log('\nkind counts:', JSON.stringify(kinds));

// Timestamped output — a rerun (e.g. to verify a fix) must never overwrite
// the pre-fix snapshot the fix script is verified against.
await (await import('node:fs/promises')).writeFile(
  `/tmp/phantom-cash-result-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  JSON.stringify({ rows: rows.map(({ docId, ...rest }) => ({ docId, ...rest })), byStore: [...byStore] }, null, 2),
);
