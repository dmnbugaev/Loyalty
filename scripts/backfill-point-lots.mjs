#!/usr/bin/env node
/**
 * Backfills point lots for balances that predate the expiry system (ADR 0007).
 * For every account with a positive balance and no lots yet, creates a single
 * lot earned in the current month, expiring at the end of the second month
 * after it (three calendar months of validity). Idempotent: accounts that
 * already have lots are skipped. Run once when deploying the expiry system.
 *
 * Usage: DATABASE_URL=... node scripts/backfill-point-lots.mjs [--dry-run]
 */
import postgres from "postgres";

const dryRun = process.argv.includes("--dry-run");

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

/** Month label 'YYYY-MM' of the current moment in the network timezone. */
function currentPeriod() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
  }).format(new Date());
}

/** UTC instant of local midnight on the 1st of the month after period + plus. */
function periodEnd(period, plusMonths) {
  const [year, month] = period.split("-").map(Number);
  const total = year * 12 + (month - 1) + plusMonths + 1;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (total % 12) + 1;
  // Moscow is a fixed UTC+3 offset; converge from a UTC guess for safety.
  let utc = Date.UTC(targetYear, targetMonth - 1, 1);
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(utc));
    const get = (type) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    if (
      get("year") === targetYear &&
      get("month") === targetMonth &&
      get("day") === 1 &&
      get("hour") === 0 &&
      get("minute") === 0
    ) {
      return new Date(utc);
    }
    utc -= (get("hour") * 60 + get("minute")) * 60_000;
  }
  return new Date(utc);
}

const sql = postgres(url, { max: 1 });
try {
  const period = currentPeriod();
  const expiresAt = periodEnd(period, 2);

  const candidates = await sql`
    select id, tenant_id, balance_points
    from accounts
    where balance_points > 0
      and not exists (select 1 from point_lots pl where pl.account_id = accounts.id)
    order by created_at
  `;

  if (candidates.length === 0) {
    console.log("Nothing to backfill: every positive balance already has lots.");
  } else {
    console.log(
      `${dryRun ? "[dry-run] " : ""}${candidates.length} account(s) to backfill, ` +
        `earned period ${period}, expiring ${expiresAt.toISOString()}`,
    );
    for (const account of candidates) {
      if (!dryRun) {
        await sql`
          insert into point_lots
            (tenant_id, account_id, earned_period, expires_at, original_points, remaining_points)
          values
            (${account.tenant_id}, ${account.id}, ${period}, ${expiresAt},
             ${account.balance_points}, ${account.balance_points})
        `;
        await sql`
          insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details)
          values (${account.tenant_id}, 'system', 'points.backfill_lot', 'account', ${account.id},
            ${JSON.stringify({ points: account.balance_points, earnedPeriod: period })})
        `;
      }
      console.log(`  account ${account.id}: ${account.balance_points} points`);
    }
    if (!dryRun) {
      console.log("Done. Balance = Σ active lots for every backfilled account.");
    }
  }
} finally {
  await sql.end();
}
