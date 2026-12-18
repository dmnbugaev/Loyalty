#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): create the Loya member for the
 * counterparty f49f203d-fab2-11f1-0a80-0539000914c1 (Lyudmila, phone
 * 9626248008) that the updated POS registered without the bonus-program
 * flag — the intake race with the POS rewriting counterparties made the
 * auto-import impossible. With the member + link in place the legacy
 * intake accrues her receipt 01571 by the book on the next touch.
 * Run: node --env-file=.env scripts/fix-lyudmila-member.mjs --apply
 * (dry-run by default).
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const CP_ID = 'f49f203d-fab2-11f1-0a80-0539000914c1';
const PHONE = '79626248008';
const FIRST_NAME = 'Людмила';

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

const tenant = await sql`
  select id from tenants where slug = 'prohook' limit 1`;
const tenantId = tenant[0].id;

const existing = await sql`
  select m.id, m.phone, m.card_number, a.balance_points
  from members m left join accounts a on a.member_id = m.id
  where m.tenant_id = ${tenantId}
    and (m.external_refs->>'msCounterpartyId' = ${CP_ID} or m.phone = ${PHONE})
  limit 3`;
if (existing.length > 0) {
  console.log('member already exists:', JSON.stringify(existing));
  await sql.end();
  process.exit(0);
}

const card = await sql`
  select coalesce(max(m.card_number), 1000000) + 1 as next
  from members m where m.tenant_id = ${tenantId}`;
const cardNumber = Number(card[0].next);
console.log('next card number:', cardNumber);

if (!APPLY) {
  console.log('DRY-RUN: would create member + account + link');
  await sql.end();
  process.exit(0);
}

const created = await sql.begin(async (tx) => {
  const [member] = await tx`
    insert into members (tenant_id, phone, first_name, status, source, card_number, external_refs)
    values (${tenantId}, ${PHONE}, ${FIRST_NAME}, 'active', 'import_moysklad', ${cardNumber},
            jsonb_build_object('msCounterpartyId', ${CP_ID}))
    returning id, phone, card_number`;
  const [account] = await tx`
    insert into accounts (member_id, tenant_id, status, balance_points)
    values (${member.id}, ${tenantId}, 'active', 0)
    returning id, balance_points`;
  return { member, account };
});

console.log('CREATED:', JSON.stringify(created));
await sql.end();
