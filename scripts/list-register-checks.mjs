#!/usr/bin/env node
/**
 * Prints the latest stored register_audit rows from system_checks (read-only):
 * ran_at, tenant, ok and a compact per-store summary. Runs on the prod server
 * where DATABASE_URL points at the production database.
 *
 * Usage: node --env-file=.env scripts/list-register-checks.mjs [limit=6]
 */
import postgres from 'postgres';

const limit = Math.min(Math.max(Number(process.argv[2]) || 6, 1), 50);
const sql = postgres(process.env.DATABASE_URL);

const rows = await sql`
  select tenant_id, ok, ran_at, details
  from system_checks
  where kind = 'register_audit'
  order by ran_at desc
  limit ${limit}
`;

for (const row of rows) {
  const details = row.details ?? {};
  const stores = Array.isArray(details.stores) ? details.stores : [];
  console.log(
    `${row.ran_at.toISOString?.() ?? row.ran_at} tenant=${row.tenant_id} ${row.ok ? 'OK' : 'ATTENTION'} ` +
      `окно ${details.windowFrom ?? '?'} .. ${details.windowTo ?? '?'}`,
  );
  for (const store of stores) {
    console.log(
      `  ${(store.storeName ?? '').slice(0, 30).padEnd(30)} ` +
        `нал ${((store.proceedsCashMinor ?? 0) / 100).toFixed(2)} ` +
        `изъято ${((store.cashoutMinor ?? 0) / 100).toFixed(2)} ` +
        `остаток ${((store.residualMinor ?? 0) / 100).toFixed(2)} ` +
        `чеков ${store.receipts ?? 0} смен ${store.shifts ?? 0}${store.openShifts ? ` (открытых ${store.openShifts})` : ''}`,
    );
    for (const violation of (store.violations ?? []).slice(0, 8)) {
      console.log(`    ! ${violation}`);
    }
  }
  if (details.error) console.log(`  error: ${details.error}`);
  if (stores.length === 0 && !details.error) console.log('  (нет точек в окне)');
}

await sql.end();
