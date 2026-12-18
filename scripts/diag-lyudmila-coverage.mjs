#!/usr/bin/env node
/**
 * Read-only diagnostics (2026-12-18): the Lyudmila receipt that the poller
 * skipped, today's accrual coverage since the partial-cutover fix, and the
 * poller cursor. Run: node --env-file=.env scripts/diag-lyudmila-coverage.mjs
 */
import postgres from 'postgres';

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const base = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ms(path) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(base + path, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
    });
    if (r.status === 429) {
      await sleep(3000);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 150)}`);
    return r.json();
  }
  throw new Error('429 exhausted');
}

const cp = await ms('/entity/counterparty/f49f203d-fab2-11f1-0a80-0539000914c1');
console.log(
  'COUNTERPARTY:',
  JSON.stringify({
    name: cp.name,
    phone: cp.phone,
    actualMobilePhone: cp.actualMobilePhone,
    bonusProgram: cp.bonusProgram,
    created: cp.created,
  }),
);

const members = await sql`
  select t.slug, m.id, m.phone, m.last_name, a.balance_points
  from members m
  join tenants t on t.id = m.tenant_id
  left join accounts a on a.member_id = m.id
  where t.slug = 'prohook'
    and (m.phone in (${cp.phone || ''}, ${cp.actualMobilePhone || ''})
         or m.external_refs->>'msCounterpartyId' = 'f49f203d-fab2-11f1-0a80-0539000914c1')
  limit 5`;
console.log('LOYA MEMBERS:', JSON.stringify(members));

const accruals = await sql`
  select l.created_at, l.points, s.name as store
  from ledger_entries l
  left join purchases p on p.id = l.purchase_id
  left join stores s on s.id = l.store_id
  where l.entry_type = 'accrual' and l.created_at >= '2026-12-18 07:42:00+00'
  order by l.created_at asc
  limit 25`;
console.log('ACCRUALS since 10:42 MSK:');
for (const r of accruals) console.log(' ', r.created_at, r.points, (r.store || '').slice(0, 28));

const cursor = await sql`
  select value from system_settings where key = 'moysklad_poller_cursor:prohook'`;
console.log('prohook cursor:', JSON.stringify(cursor[0]?.value));

// Full coverage sweep: every receipt with a REAL buyer since the Dec 17
// evening must have its accrual anchor (generic "Розничный покупатель"
// receipts are not accrued by policy — the POS update stopped attaching
// buyers to receipts).
const token2 = process.env.MOYSKLAD_TOKEN_PROHOOK;
const receipts = await ms('/entity/retaildemand?filter=moment%3E=2026-12-17%2021:05:00&limit=100&order=moment,asc&expand=agent');
const anchors = await sql`
  select idempotency_key from ledger_entries
  where idempotency_key like 'moysklad:retaildemand:%' and created_at >= '2026-12-17 17:00:00+00'`;
const anchorSet = new Set(anchors.map((a) => a.idempotency_key));
const missed = [];
for (const d of receipts.rows || []) {
  const agentName = d.agent?.name || '';
  if (!d.agent || agentName.startsWith('Розничный покупатель')) continue;
  if (!anchorSet.has(`moysklad:retaildemand:${d.id}`))
    missed.push(`${d.name} ${d.moment.slice(5, 16)} ${(d.store?.name || '').slice(0, 20)} sum=${d.sum} buyer=${agentName.slice(0, 20)} id=${d.id}`);
}
console.log(`coverage: ${receipts.rows.length} receipts, ${missed.length} real-buyer receipts WITHOUT accrual`);
for (const line of missed) console.log('  MISS:', line);

const lyudmila = await sql`
  select l.points, l.created_at from ledger_entries
  where idempotency_key = 'moysklad:retaildemand:34662c00-fab3-11f1-0a80-019b000a50c1'`;
console.log('LYUDMILA 01571:', JSON.stringify(lyudmila));

await sql.end();
