#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): Bunker cashiers search buyers by phone
 * in the MoySklad counterparties, and clients whose counterparty does not
 * exist in the Bunker MS account are "не найден". Walk every Loya Bunker
 * member with a phone, find their counterparty by phone in the Bunker MS
 * account, create the missing ones (name, phone, bonus flag on). The member
 * link (msCounterpartyId) is written back so the intake resolves them.
 *
 * Run: node --env-file=.env scripts/import-bunker-counterparties.mjs --apply
 * Dry-run by default prints the counts and a sample of missing ones.
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const LIMIT = Number(process.argv.LIMIT ?? 0); // 0 = all
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
const token = process.env.MOYSKLAD_TOKEN_BUNKER;
const base = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ms(path, init) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(base + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8', 'Content-Type': 'application/json', ...init?.headers },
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

const members = await sql`
  select m.id, m.phone, m.first_name, m.last_name, m.card_number,
         m.external_refs->>'msCounterpartyId' as linked
  from members m
  join tenants t on t.id = m.tenant_id
  join accounts a on a.member_id = m.id
  where t.slug = 'bunker' and m.phone is not null and m.status = 'active'
  order by a.balance_points desc
  ${LIMIT ? sql`limit ${LIMIT}` : sql``}`;
console.log('bunker members with phone:', members.length);

let linked = 0;
let missing = [];
for (const m of members) {
  if (m.linked) {
    linked += 1;
    continue;
  }
  missing.push(m);
}
console.log('already linked:', linked, 'missing counterparty:', missing.length);
for (const m of missing.slice(0, 10)) console.log('  e.g.', m.phone, m.last_name || '', m.first_name || '', 'card', m.card_number);
if (!APPLY) {
  console.log('DRY-RUN: would create counterparties for all missing ones');
  await sql.end();
  process.exit(0);
}

let created = 0;
let failed = 0;
for (const m of missing) {
  const digits = m.phone.replace(/\D/g, '');
  try {
    const search = await ms(`/entity/counterparty?filter=${encodeURIComponent(`phone=${digits}`)}&limit=5`);
    const found = (search.rows ?? []).find((c) => (c.phone || '').replace(/\D/g, '').endsWith(digits.slice(-10)));
    let cpId;
    if (found) {
      cpId = found.id;
    } else {
      const name = `${m.last_name ?? ''} ${m.first_name ?? ''}`.trim() || m.phone;
      const createdCp = await ms('/entity/counterparty', {
        method: 'POST',
        body: JSON.stringify({ name, phone: m.phone, bonusProgram: true }),
      });
      cpId = createdCp.id;
    }
    await sql`
      update members set external_refs = coalesce(external_refs, '{}'::jsonb) || ${sql.json({ msCounterpartyId: cpId })}::jsonb
      where id = ${m.id}`;
    created += 1;
  } catch (error) {
    failed += 1;
    console.error('FAIL', m.phone, String(error).slice(0, 120));
  }
  if (created % 250 === 0 && created > 0) console.log(`processed ${created}/${missing.length}`);
  await sleep(140);
}
console.log('created/linked:', created, 'failed:', failed);
await sql.end();
