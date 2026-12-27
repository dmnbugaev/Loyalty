#!/usr/bin/env node
/**
 * Compensates the double accrual of 2026-12-24…27: every ProHook receipt
 * finalized by the POS (purchase ms:loyaltyapi:<id>) was ALSO accrued by the
 * legacy webhook/poller intake (purchase ms:retaildemand:<id>) — the intake
 * exclusion list covered only one store while the whole network was already
 * on the POS. 1014 receipts paid points twice.
 *
 * For each such receipt a negative adjustment of the INTAKE accrual amount
 * is written (the POS accrual is canonical), clamped to the member's current
 * balance (points already spent are forgiven), with FIFO lot consumption and
 * the same balance-chain invariant the service keeps. Idempotent per intake
 * purchase id; refunds excluded; balance NEVER goes below zero.
 *
 *   COMPENSATE_APPLY=1 node scripts/compensate-intake-doubles-2026-12-27.mjs
 *   (default is dry: prints what would be written)
 */
import postgres from "postgres";

const apply = process.env.COMPENSATE_APPLY === "1";
const url = process.env.SEED_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("SEED_DATABASE_URL or DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(url, { max: 1 });

const list = await sql`
  select a.id as pos_purchase_id, b.id as intake_purchase_id,
         a.tenant_id, a.member_id, m.phone,
         coalesce(m.first_name || ' ', '') || coalesce(m.last_name, '') as name,
         (select coalesce(sum(le.points), 0) from ledger_entries le
           where le.purchase_id = a.id and le.entry_type = 'accrual') as pos_points,
         (select coalesce(sum(le.points), 0) from ledger_entries le
           where le.purchase_id = b.id and le.entry_type = 'accrual') as intake_points,
         (select balance_points from accounts ac where ac.member_id = a.member_id) as balance
  from purchases a
  join purchases b on b.member_id = a.member_id and b.tenant_id = a.tenant_id
    and b.external_ref = 'ms:retaildemand:' || substring(a.external_ref from 15)
  join members m on m.id = a.member_id
  where a.external_ref like 'ms:loyaltyapi:%'
    and not exists (select 1 from purchase_refunds r where r.purchase_id = a.id)
    and not exists (select 1 from purchase_refunds r where r.purchase_id = b.id)
  order by a.member_id, min(b.created_at) over (partition by a.member_id)`;

const real = list.filter(
  (row) => Number(row.pos_points) > 0 && Number(row.intake_points) > 0,
);
let totalPoints = 0;
let forgivenMembers = new Set();
console.log(
  `двойных чеков: ${list.length}, с двумя начислениями: ${real.length}${apply ? " — ПРИМЕНЯЮ" : " — dry"}`,
);

for (const row of real) {
  const intakePoints = Number(row.intake_points);
  const balance = Number(row.balance);
  const points = -Math.min(intakePoints, Math.max(balance, 0));
  if (points === 0) {
    forgivenMembers.add(row.member_id);
    continue;
  }
  totalPoints += points;
  if (!apply) {
    if (points > -intakePoints)
      console.log(
        `  ~ ${row.phone ?? ""} ${row.name}: −${-points} из ${intakePoints} (баланс ${balance} — часть прощена)`,
      );
    continue;
  }
  await sql.begin(async (tx) => {
    const [account] = await tx`
      select id, tenant_id, balance_points from accounts
      where id = (select id from accounts where member_id = ${row.member_id})
      for update`;
    const pointsNow = -Math.min(intakePoints, Math.max(account.balance_points, 0));
    if (pointsNow === 0) return;
    const key = `fix-20271227-intake-double:${row.intake_purchase_id}`;
    const [entry] = await tx`
      insert into ledger_entries (tenant_id, account_id, entry_type, points,
        balance_before, balance_after, purchase_id, related_entry_id, source, reason, idempotency_key)
      values (${account.tenant_id}, ${account.id}, 'adjustment', ${pointsNow},
        ${account.balance_points}, ${account.balance_points + pointsNow}, ${row.intake_purchase_id}, null,
        'system', ${"Компенсация двойного начисления intake (чек задвоен POS+intake, 24–27.12)"}, ${key})
      on conflict (idempotency_key) where idempotency_key is not null
      do nothing
      returning id, balance_after`;
    if (!entry) return;
    await tx`
      update accounts set balance_points = ${entry.balance_after}, updated_at = now()
      where id = ${account.id}`;
    await tx`
      insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, event_key, details)
      values (${account.tenant_id}, 'system', 'fix.intake_double_compensated', 'ledger_entry', ${entry.id}, ${key},
        ${sql.json({ points: pointsNow, intakePurchaseId: row.intake_purchase_id, posPurchaseId: row.pos_purchase_id })})`;
    // FIFO consumption of the same lots the balance sits on.
    let left = -pointsNow;
    const lots = await tx`
      select id, remaining_points from point_lots
      where account_id = ${account.id} and remaining_points > 0
      order by expires_at asc, created_at asc
      for update`;
    for (const lot of lots) {
      if (left === 0) break;
      const take = Math.min(Number(lot.remaining_points), left);
      left -= take;
      await tx`
        update point_lots set remaining_points = ${Number(lot.remaining_points) - take}, updated_at = now()
        where id = ${lot.id}`;
    }
  });
}

const totals = await sql`
  select count(*)::int as n, coalesce(sum(le.points), 0)::bigint as points
  from ledger_entries le
  where le.idempotency_key like 'fix-20271227-intake-double:%'`;
console.log(
  `\nИТОГО: компенсаций в БД ${totals[0].n} на ${Number(totals[0].points)} б.${
    forgivenMembers.size ? `, прощено (баланс 0) участников: ${forgivenMembers.size}` : ""
  }`,
);
await sql.end();
