#!/usr/bin/env node
/**
 * Tails of the 2026-12-24..31 reconciliation: receipts that the POS finalized
 * with Loyalty (purchase ms:loyaltyapi:<uuid>) were later DELETED in MoySklad
 * (HTTP 404 — no return documents exist for their sums either). The purchases
 * and their accruals are still in the Loyalty DB, so members keep points for
 * sales that never stood.
 *
 * Part A (this script): for every such purchase, a negative adjustment of the
 * accrued points, clamped to the current balance (spent points are forgiven),
 * FIFO lot consumption, balance-chain invariant, idempotent per purchase id.
 * Purchases with any purchase_refunds row are skipped (already compensated).
 *
 *   COMPENSATE_APPLY=1 node scripts/compensate-ms-deleted-2026-12-30.mjs [FROM] [TO]
 *   (default dry; default window 2026-12-24 .. 2026-12-31, MSK days)
 *
 * Runs on the prod server (DATABASE_URL + MOYSKLAD_TOKEN_*).
 */
import postgres from "postgres";

const apply = process.env.COMPENSATE_APPLY === "1";
const FROM = process.argv[2] ?? "2026-12-24";
const TO = process.argv[3] ?? "2026-12-31";
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(url, { max: 1 });
const MS = "https://api.moysklad.ru/api/remap/1.2";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tenants = [
  { slug: "prohook", token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: "bunker", token: process.env.MOYSKLAD_TOKEN_BUNKER },
];

const rows = await sql`
  select p.id, p.tenant_id, t.slug, p.member_id, p.external_ref, p.amount_minor, p.purchased_at,
         coalesce(m.first_name || ' ', '') || coalesce(m.last_name, '') as name, m.phone,
         (select coalesce(sum(le.points), 0) from ledger_entries le
           where le.purchase_id = p.id and le.entry_type = 'accrual') as accrued,
         (select count(*) from purchase_refunds r where r.purchase_id = p.id) as refund_count,
         (select balance_points from accounts ac where ac.member_id = p.member_id) as balance
  from purchases p
  join tenants t on t.id = p.tenant_id
  join members m on m.id = p.member_id
  where p.external_ref like 'ms:%'
    and p.purchased_at >= ${FROM} and p.purchased_at < ${TO}`;

console.log(`покупок в окне ${FROM}..${TO}: ${rows.length}; листаю чеки МС одним проходом…`);

/** Walks retaildemand pages for the window; ~90 requests instead of one per purchase. */
async function listMsDemandIds(token) {
  const ids = new Set();
  const filter = encodeURIComponent(`moment>=${FROM} 00:00:00;moment<${TO} 00:00:00`);
  for (let offset = 0; ; offset += 100) {
    let page = null;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        const response = await fetch(
          `${MS}/entity/retaildemand?offset=${offset}&limit=100&filter=${filter}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (response.status === 429 || response.status >= 500) {
          await sleep(attempt * 2000);
          continue;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        page = await response.json();
        break;
      } catch (error) {
        if (String(error.message).startsWith("HTTP")) throw error;
        await sleep(attempt * 2000);
      }
    }
    if (!page) throw new Error("retries exhausted");
    for (const row of page.rows ?? []) ids.add(row.id);
    if (offset + 100 >= (page.meta?.size ?? 0)) break;
    await sleep(300);
  }
  return ids;
}

const msIdsBySlug = new Map();
for (const tenant of tenants) {
  if (!tenant.token) continue;
  msIdsBySlug.set(tenant.slug, await listMsDemandIds(tenant.token));
  console.log(`  ${tenant.slug}: ${msIdsBySlug.get(tenant.slug).size} чеков в МС`);
}

const deleted = rows.filter(
  (row) => !msIdsBySlug.get(row.slug)?.has(row.external_ref.replace(/^ms:[a-z]+:/, "")),
);

console.log(`удалено в МС: ${deleted.length}${apply ? " — ПРИМЕНЯЮ" : " — dry"}`);
let totalPoints = 0;
const plan = [];
for (const row of deleted) {
  const accrued = Number(row.accrued);
  const balance = Number(row.balance ?? 0);
  if (row.refund_count > 0) {
    console.log(`  ! ${row.phone ?? ""} ${row.name}: возврат уже компенсирован — пропуск`);
    continue;
  }
  if (accrued <= 0) {
    console.log(`  - ${row.phone ?? ""} ${row.name}: начислений нет (${(row.amount_minor / 100).toFixed(2)} ₽) — нечего изымать`);
    continue;
  }
  const points = -Math.min(accrued, Math.max(balance, 0));
  if (points === 0) {
    console.log(`  ~ ${row.phone ?? ""} ${row.name}: −0 из ${accrued} (баланс ${balance} — прощено)`);
    continue;
  }
  totalPoints += points;
  plan.push({ row, points });
  console.log(
    `  ${row.external_ref.slice(0, 30)} ${row.phone ?? ""} ${row.name}: ${(row.amount_minor / 100).toFixed(2)} ₽ → −${-points} из ${accrued} (баланс ${balance}${points > -accrued ? ", часть прощена" : ""})`,
  );
}
console.log(`итого к изъятию: ${totalPoints} б.`);

if (!apply || plan.length === 0) {
  if (!apply) console.log("dry — для применения запусти с COMPENSATE_APPLY=1");
  await sql.end();
  process.exit(0);
}

for (const { row, points } of plan) {
  await sql.begin(async (tx) => {
    const [account] = await tx`
      select id, tenant_id, balance_points from accounts
      where member_id = ${row.member_id}
      for update`;
    const pointsNow = -Math.min(Number(row.accrued), Math.max(account.balance_points, 0));
    if (pointsNow === 0) return;
    const key = `fix-20261230-ms-deleted:${row.id}`;
    const [entry] = await tx`
      insert into ledger_entries (tenant_id, account_id, entry_type, points,
        balance_before, balance_after, purchase_id, related_entry_id, source, reason, idempotency_key)
      values (${account.tenant_id}, ${account.id}, 'adjustment', ${pointsNow},
        ${account.balance_points}, ${account.balance_points + pointsNow}, ${row.id}, null,
        'system', ${"Компенсация начисления по чеку, удалённому из МойСклад (продажа не состоялась, окно 24–31.12)"}, ${key})
      on conflict (idempotency_key) where idempotency_key is not null
      do nothing
      returning id, balance_after`;
    if (!entry) return;
    await tx`
      update accounts set balance_points = ${entry.balance_after}, updated_at = now()
      where id = ${account.id}`;
    await tx`
      insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, event_key, details)
      values (${account.tenant_id}, 'system', 'fix.ms_deleted_compensated', 'ledger_entry', ${entry.id}, ${key},
        ${sql.json({ points: pointsNow, purchaseId: row.id, externalRef: row.external_ref })})`;
    // FIFO consumption of the lots the balance sits on.
    let left = -pointsNow;
    const lots = await tx`
      select id, remaining_points from point_lots
      where account_id = ${account.id} and remaining_points > 0
      order by expires_at nulls last, created_at`;
    for (const lot of lots) {
      if (left <= 0) break;
      const take = Math.min(left, lot.remaining_points);
      await tx`
        update point_lots set remaining_points = ${lot.remaining_points - take}
        where id = ${lot.id}`;
      left -= take;
    }
    console.log(`  ✓ ${row.external_ref.slice(0, 30)}: −${-pointsNow} б., баланс ${entry.balance_after}`);
  });
}
console.log("готово");
await sql.end();
