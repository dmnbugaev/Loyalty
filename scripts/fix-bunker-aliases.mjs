#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): the Bunker poller pass has been failing
 * since Dec 17 ~18:01 MSK on three counterparties that match a member by
 * phone while that member already owns a different msCounterpartyId
 * ("conflicts with member ... manual resolution needed"). Every failing pass
 * freezes the poller cursor, so Bunker accruals have been stuck. Register
 * each conflicting counterparty as an ALIAS of the matched member (the same
 * manual resolution the prohook duplicates got) and verify the pass goes
 * clean afterwards.
 * Run: node --env-file=.env scripts/fix-bunker-aliases.mjs --apply
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

// From the service warnings: counterparty id → member id it resolves to.
const CONFLICTS = [
  { cp: '9f72def6-fa3c-11f1-0a80-02410021311d', member: '01a22754-3f34-7968-81d2-17cf71360ce4' },
  { cp: '00b3d8d7-faaa-11f1-0a80-034f000826a9', member: '01a22754-b78e-757d-a3b0-4b24f1eca6df' },
  { cp: '4fffb7f7-fa2b-11f1-0a80-2150001c2211', member: '01a22754-3ff1-7a84-a9ce-cd30a6dca9ea' },
];

for (const { cp, member } of CONFLICTS) {
  const rows = await sql`
    select m.phone, m.external_refs::text as refs,
           m.external_refs->>'msCounterpartyId' as primary_cp
    from members m where m.id = ${member} limit 1`;
  const info = rows[0];
  if (!info) {
    console.log(`member ${member} not found`);
    continue;
  }
  const refs = JSON.parse(info.refs ?? '{}');
  const aliases = Array.isArray(refs.msAliasCounterpartyIds) ? refs.msAliasCounterpartyIds : [];
  const already = aliases.includes(cp) || info.primary_cp === cp;
  console.log(`member ${member} (${info.phone}): primary=${info.primary_cp ?? 'none'}, aliases=${aliases.length}${already ? ' — already covered' : ''}`);
  if (!already && APPLY) {
    await sql`
      update members
      set external_refs = jsonb_set(
        external_refs,
        '{msAliasCounterpartyIds}',
        coalesce(external_refs->'msAliasCounterpartyIds', '[]'::jsonb) || ${JSON.stringify([cp])}::jsonb,
        true)
      where id = ${member}`;
    console.log('  alias registered');
  }
}

await sql.end();
