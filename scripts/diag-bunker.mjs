#!/usr/bin/env node
/**
 * Read-only diagnostics (2026-12-18): "все люди из бонусной пропали" at
 * Bunker — how many counterparties the Bunker MoySklad account actually
 * has, how many carry the bonus-program flag, and what our side holds.
 * Run: node --env-file=.env scripts/diag-bunker.mjs
 */
import postgres from 'postgres';

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
const token = process.env.MOYSKLAD_TOKEN_BUNKER;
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
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  throw new Error('429 exhausted');
}

// Sample the counterparty table by phone-presence and bonus flag
const pages = [0, 1000, 5000, 20000];
for (const offset of pages) {
  const data = await ms(`/entity/counterparty?limit=5&offset=${offset}&order=updated,desc`);
  const rows = data.rows ?? [];
  console.log(`counterparty offset=${offset}: totalSize=${data.meta?.size}, shown=${rows.length}`);
  for (const r of rows.slice(0, 3)) console.log('   ', r.id?.slice(0, 8), r.name?.slice(0, 30), 'phone=', r.phone || r.actualMobilePhone || '-', 'bonusProgramHref=', (r.bonusProgram?.meta?.href || '-').slice(-45), 'upd=', (r.updated || '').slice(0, 16));
  if (offset === 0 && rows.length > 0) {
    const full = await ms(`/entity/counterparty/${rows[0].id}`);
    const bonusKeys = Object.keys(full).filter((k) => k.toLowerCase().includes('bonus'));
    console.log('   FIRST CP bonus keys:', bonusKeys.join(',') || 'none');
    for (const k of bonusKeys) console.log('   ', k, '=', JSON.stringify(full[k]).slice(0, 300));
    await sleep(400);
  }
  await sleep(400);
}

const flagged = await ms('/entity/counterparty?limit=5&order=updated,desc');
console.log('recent counterparties sample:', (flagged.rows ?? []).length);
for (const r of flagged.rows ?? []) console.log('   ', r.name?.slice(0, 30), 'phone=', r.phone || r.actualMobilePhone || '-', 'upd=', (r.updated || '').slice(0, 16));

const storesAll = await sql`
  select t.slug, s.name, s.status, s.external_id
  from stores s join tenants t on t.id = s.tenant_id
  order by t.slug, s.name`;
for (const r of storesAll) console.log('STORE:', r.slug, '|', r.name.slice(0, 30), '| msStore=', r.external_id ?? 'none', '|', r.status);

const [bunker] = await sql`
  select t.id, count(m.id)::int as members,
         count(m.id) filter (where a.balance_points > 0)::int as with_balance
  from tenants t
  left join members m on m.tenant_id = t.id
  left join accounts a on a.member_id = m.id
  where t.slug = 'bunker'
  group by t.id`;
console.log('LOYA bunker:', JSON.stringify(bunker));

const sqlConfig = { tenantId: bunker.id };
const linked = await sql`
  select count(*)::int as n from members m
  where m.tenant_id = ${bunker.id} and m.external_refs->>'msCounterpartyId' is not null`;
console.log('bunker members with msCounterpartyId link:', linked[0].n);

// Vendor app install state (is the Loya solution Activated in MoySklad?)
const msapp = await sql`
  select key, value from system_settings where key like 'msapp.%' order by key`;
for (const r of msapp) console.log('MSAPP:', r.key, JSON.stringify(r.value));

const bunkerCursor = await sql`
  select value from system_settings where key = 'moysklad_poller_cursor:bunker'`;
console.log('bunker cursor:', JSON.stringify(bunkerCursor[0]?.value));
const bunkerAccruals = await sql`
  select l.created_at, l.points, s.name as store
  from ledger_entries l
  left join purchases p on p.id = l.purchase_id
  left join stores s on s.id = l.store_id
  where l.entry_type = 'accrual' and l.created_at >= '2026-12-18 08:00:00+00'
    and l.tenant_id = ${sqlConfig.tenantId}
  order by l.created_at asc limit 15`;
console.log('BUNKER accruals since 11:00 MSK:');
for (const r of bunkerAccruals) console.log(' ', r.created_at, r.points, 'pts', (r.store || '').slice(0, 28));

// Who owns the three conflict counterparties (blocks the bunker poller)?
const OWNERS = [
  '9f72def6-fa3c-11f1-0a80-02410021311d',
  '00b3d8d7-faaa-11f1-0a80-034f000826a9',
  '4fffb7f7-fa2b-11f1-0a80-2150001c2211',
];
const owners = await sql`
  select m.id, m.phone, m.last_name, m.first_name, m.external_refs->>'msCounterpartyId' as primary_cp,
         m.external_refs->'msAliasCounterpartyIds' as aliases
  from members m
  where m.tenant_id = (select id from tenants where slug = 'bunker')
    and m.external_refs->>'msCounterpartyId' = any(${OWNERS})
  limit 5`;
console.log('CONFLICT counterparties current owners:', JSON.stringify(owners));

// The concrete buyer the cashier could not find: 89268873732
const probe = '89268873732';
for (const [label, tok] of [['prohook', process.env.MOYSKLAD_TOKEN_PROHOOK], ['bunker', token]]) {
  try {
    const r = await fetch(`${base}/entity/counterparty?filter=${encodeURIComponent(`phone=${probe}`)}&limit=5`, {
      headers: { Authorization: `Bearer ${tok}`, Accept: 'application/json;charset=utf-8' },
    });
    const body = await r.json();
    console.log(`counterparty search ${probe} @${label}: HTTP ${r.status}`, JSON.stringify((body.rows ?? []).map((x) => ({ id: x.id, name: x.name, phone: x.phone, bonus: x.bonusProgram === true }))));
  } catch (error) {
    console.log(`counterparty search ${probe} @${label}: FAILED ${String(error).slice(0, 150)}`);
  }
  await sleep(400);
}
// Raw field dump: does the MS API expose bonusProgram on a counterparty at all?
const sample = await ms('/entity/counterparty?limit=1&order=updated,desc');
if ((sample.rows ?? []).length > 0) {
  const raw = sample.rows[0];
  console.log('RAW counterparty fields:', JSON.stringify({ name: raw.name, phone: raw.phone, bonusProgram: raw.bonusProgram, hasBonusKey: 'bonusProgram' in raw }));
}
const ourMembers = await sql`
  select t.slug, m.id, m.phone, m.card_number, a.balance_points
  from members m join tenants t on t.id = m.tenant_id
  left join accounts a on a.member_id = m.id
  where right(m.phone, 10) = '89268873732' limit 5`;
console.log('LOYA members for the phone:', JSON.stringify(ourMembers));


// Bonus programs and cards in the Bunker account (where the cashier panel
// takes its "bonus" customers from)
try {
  const programs = await ms('/entity/bonusprogram');
  console.log('BONUS PROGRAMS:', JSON.stringify((programs.rows ?? []).map((x) => ({ id: x.id, name: x.name, active: x.active,  }))));
} catch (e) {
  console.log('bonusprogram list FAILED:', String(e).slice(0, 150));
}
try {
  const cp = await ms('/entity/counterparty/f49f203d-fab2-11f1-0a80-0539000914c1');
  console.log('PROHOOK sample raw keys with bonus:', JSON.stringify(Object.keys(cp).filter((k) => k.toLowerCase().includes('bonus'))));
} catch (e) { console.log('prohook sample failed'); }
try {
  const cards = await ms('/entity/bonusprogram/6d8de650-3efb-11f0-0a80-19dc002478e6');
  console.log('BUNKER PROGRAM 6d8de650:', JSON.stringify({ name: cards.name, active: cards.active, appliedTo: cards.appliedTo ?? null }));
} catch (e) {
  console.log('program detail FAILED:', String(e).slice(0, 150));
}

await sql.end();
