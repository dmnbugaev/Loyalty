#!/usr/bin/env node
/**
 * Archives the leftover acceptance-test promotions that were never cleaned
 * up: titles starting with "LIVE-VERIFY:" (live-verify-xros.mjs end-to-end
 * check) or "ПРИЁМКА:" (LoyaltyAPI acceptance). They kept discounting real
 * receipts at the registers (incident 2026-12-30: −50% on XROS cartridges
 * at Moscow stores; the SMM team never created them).
 *
 * Guarded by the title prefixes ONLY — a promotion not named like a test
 * one is never touched. Dry-run by default; --apply to write. Audited per
 * archived promotion.
 *
 * Usage (on the server): node --env-file=.env scripts/archive-test-promotions.mjs [--apply]
 */
import postgres from "postgres";

const apply = process.argv.includes("--apply");
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

const rows = await sql`
  select p.id, p.tenant_id, t.slug, p.title, p.status, p.created_at
  from promotions p
  join tenants t on t.id = p.tenant_id
  where p.status in ('active', 'scheduled')
    and (p.title like 'LIVE-VERIFY:%' or p.title like 'ПРИЁМКА:%')`;

if (rows.length === 0) {
  console.log("тестовых акций не найдено — чисто");
  await sql.end();
  process.exit(0);
}

for (const row of rows) {
  console.log(
    `[${row.slug}] "${row.title}" (${row.status}, создано ${row.created_at.toISOString().slice(0, 16)}) → archived${apply ? "" : " (dry)"}`,
  );
}
if (!apply) {
  console.log("dry-run only — rerun with --apply to write");
  await sql.end();
  process.exit(0);
}

for (const row of rows) {
  await sql.begin(async (tx) => {
    await tx`
      update promotions set status = 'archived', updated_at = now()
      where id = ${row.id} and status in ('active', 'scheduled')`;
    await tx`
      insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details, event_key)
      values (
        ${row.tenant_id},
        'system',
        'promotion.status_changed',
        'promotion',
        ${row.id},
        ${sql.json({
          to: "archived",
          reason:
            "leftover acceptance-test promotion discounting real receipts (incident 2026-12-30: unexplained XROS −50% at Moscow stores), archived per owner request",
        })},
        ${`promotion.test-cleanup:${row.id}`}
      )`;
  });
}
console.log(`archived ${rows.length}`);
await sql.end();
