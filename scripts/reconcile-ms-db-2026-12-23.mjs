#!/usr/bin/env node
/**
 * Cross-check MoySklad receipts against the Loyalty production DB (real data)
 * for 2026-12-16 .. 2026-12-24. Runs ON the prod server (needs DATABASE_URL
 * and MOYSKLAD_TOKEN_* in env). Read-only.
 *
 * For every DB purchase (program-member receipt): externalRef carries the MS
 * document UUID (`ms:retaildemand:<uuid>`); resolve it directly in MS and
 * compare the amount; flag missing receipts and amount mismatches. Refunds
 * (purchase_refunds) are paired with retailsalesreturn by store+amount+day.
 *
 * Run: node --env-file=/var/www/Loyalty/.env scripts/reconcile-ms-db-2026-12-23.mjs [FROM] [TO]
 *   FROM/TO — MSK calendar days, default 2026-12-16 .. 2026-12-24 (TO exclusive).
 */
import pg from 'postgres';

const sql = pg(process.env.DATABASE_URL, { max: 1 });
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let a = 1; a <= 6; a += 1) {
      const response = await fetch(`${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(a * 2000);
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

// Window args: [FROM] [TO], MSK calendar days (default 2026-12-16 .. 2026-12-24).
const dateArg = (raw) => (/^\d{4}-\d{2}-\d{2}$/.test(raw ?? '') ? raw : null);
const FROM = dateArg(process.argv[2]) ?? '2026-12-16';
const TO_EXCLUSIVE = dateArg(process.argv[3]) ?? '2026-12-24';

const purchases = await sql`
  select p.id, p.external_ref, p.amount_minor, p.purchased_at, st.external_id as ms_store,
         st.name as store_name, t.slug as tenant
  from purchases p
  join stores st on st.id = p.store_id
  join tenants t on t.id = p.tenant_id
  where p.purchased_at >= ${FROM} and p.purchased_at < ${TO_EXCLUSIVE}
  order by p.purchased_at`;
const refunds = await sql`
  select r.id, r.amount_minor, r.created_at, p.external_ref, st.external_id as ms_store,
         st.name as store_name, t.slug as tenant
  from purchase_refunds r
  join purchases p on p.id = r.purchase_id
  join stores st on st.id = p.store_id
  join tenants t on t.id = p.tenant_id
  where r.created_at >= ${FROM} and r.created_at < ${TO_EXCLUSIVE}`;

console.log(`DB: purchases ${purchases.length}, refunds ${refunds.length} за ${FROM}..${TO_EXCLUSIVE}`);

const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];
const msById = new Map(); // slug|uuid -> demand
const msReturns = [];
for (const t of tenants) {
  if (!t.token) continue;
  const windowFilter = `filter=moment>=${FROM} 00:00:00;moment<=${TO_EXCLUSIVE} 00:00:00`;
  const demands = await listAll(t.token, 'retaildemand', windowFilter);
  const returns = await listAll(t.token, 'retailsalesreturn', windowFilter);
  for (const d of demands) msById.set(`${t.slug}|${d.id}`, d);
  for (const r of returns) msReturns.push({ ...r, tenant: t.slug });
}

let missing = 0;
let mismatched = 0;
let okCount = 0;
const problems = [];
for (const p of purchases) {
  const uuid = String(p.external_ref ?? '').split(':').pop();
  const d = msById.get(`${p.tenant}|${uuid}`);
  if (!d) {
    missing += 1;
    problems.push(`НЕТ В МС: ${p.tenant} ${p.store_name} ${p.external_ref} сумма ${money(p.amount_minor)} от ${new Date(p.purchased_at).toISOString().slice(0, 16)}`);
    continue;
  }
  if (Math.abs((d.sum ?? 0) - Number(p.amount_minor)) > 1) {
    mismatched += 1;
    problems.push(`СУММА: ${p.tenant} ${p.store_name} ${p.external_ref} БД ${money(p.amount_minor)} vs МС ${money(d.sum)} (момент ${d.moment.slice(0, 16)})`);
    continue;
  }
  okCount += 1;
}
console.log(`\nСовпало: ${okCount}, нет в МС: ${missing}, сумма расходится: ${mismatched}`);
const byDate = new Map();
for (const line of problems) {
  const m = line.match(/от (\d{4}-\d{2}-\d{2})/);
  const d = m ? m[1] : '?';
  const kind = line.startsWith('НЕТ В МС') ? 'нет в МС' : 'сумма';
  const k = `${d} ${kind}`;
  byDate.set(k, (byDate.get(k) ?? 0) + 1);
}
console.log('--- Проблемы по дням ---');
for (const [k, n] of [...byDate.entries()].sort()) console.log(`${k}: ${n}`);
for (const line of problems) console.log(line);

// Refunds: DB refund amount should exist as an MS return for the same receipt store
console.log(`\nВозвраты в БД: ${refunds.length}; возвратов в МС: ${msReturns.length}`);
for (const r of refunds) {
  const sameStore = msReturns.filter((m) => m.tenant === r.tenant && (m.retailStore?.meta?.href ?? '').endsWith(r.ms_store));
  const near = sameStore.filter((m) => Math.abs((m.sum ?? 0) - Number(r.amount_minor)) <= 1);
  if (near.length === 0) {
    console.log(`ВОЗВРАТ НЕТ ПАРЫ: ${r.tenant} ${r.store_name} чек ${r.external_ref} сумма ${money(r.amount_minor)} от ${new Date(r.created_at).toISOString().slice(0, 16)}`);
  }
}

await sql.end();
