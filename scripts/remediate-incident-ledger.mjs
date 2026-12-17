#!/usr/bin/env node
/**
 * 2026-12-17 incident ledger remediation (points side; the MoySklad receipt
 * side is scripts/restore-ms-receipts-incident.mjs).
 *
 * A. Refund the one REAL redemption burned by the incident (-100 points,
 *    request 01a2816a-...): its receipt (retaildemand 76fcb696-...) was
 *    deleted from MoySklad after the phantom discount, so the redemption can
 *    never be paid out. Replicates cancelRedemption (ledger.service.ts:897)
 *    after clearing the dead purchaseId: +100 compensating adjustment with
 *    related_entry_id, a fresh expirable lot, audit + outbox rows, request
 *    → cancelled. Idempotent via the ledger idempotency key.
 *
 * B. Cancel the two stuck redemption requests that have NO ledger entry
 *    (test artifacts bound to receipts deleted from MoySklad): status only,
 *    NO points are returned — there is nothing to return. Prevents the
 *    sweeper from retrying them every 30 s ("Проводка списания не найдена").
 *
 * C. Refund accruals of purchases whose MoySklad receipts were deleted
 *    (there are no DELETE webhooks — moysklad.client.ts — so these points
 *    were issued for sales that no longer exist). Replicates refundAccrual
 *    (ledger.service.ts:1147): -points refund entry with related_entry_id,
 *    source-lot-then-FIFO consumption, guarded by the current balance.
 *
 * Every step is append-only (ADR 0005): nothing is deleted or rewritten.
 * After the run, an invariant check prints balance = Σ entries = Σ lots
 * for every affected account.
 *
 * Env: DATABASE_URL (read-only concerns aside, this writes: run against
 * production consciously). Usage:
 *   node scripts/remediate-incident-ledger.mjs            # plan (no writes)
 *   node scripts/remediate-incident-ledger.mjs --apply
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false });

/** Request 01a2816a: -100 points, receipt deleted from MoySklad. */
const REAL_REDEMPTION_REQUEST_ID = '01a2816a-d0de-7a1e-93df-3fa9f36509a3';
/** Stuck requests without a ledger redemption entry (test artifacts). */
const STUCK_REQUEST_IDS = [
  '01a2801f-d264-7e56-8665-1ff61153bfdb',
  '01a2806e-e55a-7b84-adb2-fd8d687b6046',
];
/** MoySklad documents that 404 on 2026-12-17 (deleted after patching). */
const DELETED_MS_DOCS = [
  { entity: 'retaildemand', docId: '4ac645b8-f9b1-11f1-0a80-196c000e0569' },
  { entity: 'retaildemand', docId: 'c56d2765-f9b0-11f1-0a80-196c000de9c3' },
  { entity: 'retaildemand', docId: '76fcb696-f9b1-11f1-0a80-1f89000e474d' },
  { entity: 'retaildemand', docId: 'ccad64dd-f9b1-11f1-0a80-11bf000da359' },
  { entity: 'demand', docId: 'f13093b1-f97d-11f1-0a80-0b8500021551' },
  { entity: 'demand', docId: '0b705114-f97f-11f1-0a80-053600024dce' },
  { entity: 'demand', docId: 'f2a02957-f985-11f1-0a80-1f89000494e6' },
  { entity: 'demand', docId: 'be0915fa-f98a-11f1-0a80-0db30005d2e0' },
  { entity: 'demand', docId: 'f4923f3c-f98a-11f1-0a80-196c0005dac5' },
  { entity: 'demand', docId: 'ff690f8f-f98a-11f1-0a80-072a00055fab' },
];

const INCIDENT_REASON =
  'Инцидент 2026-12-17: фантомная скидка в чеке, чек удалён из МойСклад — баллы возвращены';

// Same math as src/ledger/period.ts (Moscow is fixed UTC+3, no DST since 2011).
function periodOfMoscow(date) {
  const msk = new Date(date.getTime() + 3 * 3600_000);
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, '0')}`;
}
function periodEndExclusiveMoscow(period, plusMonths) {
  const [year, month] = period.split('-').map(Number);
  const total = year * 12 + (month - 1) + plusMonths + 1;
  return new Date(Date.UTC(Math.floor(total / 12), (total % 12) + 1 - 1, 1) - 3 * 3600_000);
}

const report = { apply: APPLY, redemption: null, stuck: [], accrualRefunds: [], invariant: [] };

/* ------------------------------------------------------------------ */
/* A. Real redemption refund                                           */
/* ------------------------------------------------------------------ */
{
  const [request] = await sql`
    select * from redemption_requests where id = ${REAL_REDEMPTION_REQUEST_ID}`;
  if (!request) throw new Error(`request ${REAL_REDEMPTION_REQUEST_ID} not found`);
  report.redemption = { requestId: request.id, status: request.status, purchaseId: request.purchase_id };

  const [entry] = await sql`
    select * from ledger_entries
    where redemption_request_id = ${request.id} and entry_type = 'redemption'
    limit 1`;
  if (!entry) throw new Error('redemption ledger entry not found — refusing to touch points');
  report.redemption.entry = { id: entry.id, points: entry.points };

  const idempotencyKey = `incident-20261217:redemption-cancel:${request.id}`;
  const [existing] = await sql`
    select id from ledger_entries where idempotency_key = ${idempotencyKey} limit 1`;
  if (existing) {
    report.redemption.note = 'already refunded (idempotency key exists)';
  } else {
    const [returned] = await sql`
      select coalesce(sum(points), 0)::int as total from ledger_entries
      where related_entry_id = ${entry.id} and entry_type = 'adjustment'`;
    const give = Math.abs(entry.points) - (returned?.total ?? 0);
    report.redemption.give = give;
    if (give > 0) {
      report.redemption.planned = !APPLY;
      if (APPLY) {
        await sql.begin(async (tx) => {
          const [account] = await tx`
            select * from accounts where id = ${request.account_id} for update`;
          if (!account) throw new Error(`account ${request.account_id} not found`);

          const [adjustment] = await tx`
            insert into ledger_entries
              (account_id, tenant_id, entry_type, points, balance_before, balance_after,
               store_id, source, redemption_request_id, related_entry_id, reason,
               rule_snapshot, idempotency_key)
            values
              (${request.account_id}, ${request.tenant_id}, 'adjustment', ${give},
               ${account.balance_points}, ${account.balance_points + give},
               ${request.store_id}, 'admin_panel', ${request.id}, ${entry.id},
               ${'Отмена подтверждённого списания: ' + INCIDENT_REASON},
               ${JSON.stringify({ kind: 'redemption_cancel', redemptionRequestId: request.id })}::jsonb,
               ${idempotencyKey})
            returning id, balance_after`;
          report.redemption.adjustmentEntryId = adjustment.id;

          await tx`
            update accounts set balance_points = ${adjustment.balance_after}, updated_at = now()
            where id = ${request.account_id}`;

          await tx`
            insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details)
            values (${request.tenant_id}, 'system', 'ledger.adjustment', 'ledger_entry', ${adjustment.id},
              ${JSON.stringify({ points: give, balanceAfter: adjustment.balance_after, reason: INCIDENT_REASON })}::jsonb)`;

          await tx`
            insert into outbox_events (event_type, payload)
            values ('points.adjustment',
              ${JSON.stringify({ tenantId: request.tenant_id, accountId: request.account_id, entryId: adjustment.id, points: give, balanceAfter: adjustment.balance_after })}::jsonb)`;

          const period = periodOfMoscow(new Date());
          await tx`
            insert into point_lots
              (tenant_id, account_id, source_entry_id, earned_period, expires_at,
               original_points, remaining_points, status)
            values (${request.tenant_id}, ${request.account_id}, ${adjustment.id}, ${period},
              ${periodEndExclusiveMoscow(period, 2)}, ${give}, ${give}, 'active')`;

          await tx`
            update redemption_requests
            set status = 'cancelled', cancel_reason = ${INCIDENT_REASON}, purchase_id = null, updated_at = now()
            where id = ${request.id}`;
          report.redemption.done = true;
        });
      }
    } else {
      // Points already returned (e.g. the MoySklad return flow wrote a
      // compensating adjustment) — nothing to do, and that is fine.
      report.redemption.note = 'already refunded, no action needed';
    }
  }
}

/* ------------------------------------------------------------------ */
/* B. Stuck requests without ledger entries — status only              */
/* ------------------------------------------------------------------ */
for (const requestId of STUCK_REQUEST_IDS) {
  const [entry] = await sql`
    select id from ledger_entries where redemption_request_id = ${requestId} limit 1`;
  if (entry) {
    report.stuck.push({ requestId, skipped: 'ledger entry exists — refusing status-only cancel' });
    continue;
  }
  let updated = null;
  if (APPLY) {
    updated = await sql`
      update redemption_requests
      set status = 'cancelled', cancel_reason = ${'Инцидент 2026-12-17: заявка зависла на удалённом/тестовом чеке МойСклад; проводки списания не было, баллы не возвращаются'},
          purchase_id = null, updated_at = now()
      where id = ${requestId} and status = 'confirmed'
      returning id`;
  }
  report.stuck.push({ requestId, cancelled: APPLY && updated?.length === 1 });
}

/* ------------------------------------------------------------------ */
/* C. Accruals of purchases whose MS receipts were deleted             */
/* ------------------------------------------------------------------ */
for (const { entity, docId } of DELETED_MS_DOCS) {
  const externalRef = `ms:${entity}:${docId}`;
  const purchases = await sql`
    select id, tenant_id, store_id, member_id, external_ref, amount_minor
    from purchases where external_ref = ${externalRef}`;
  for (const purchase of purchases) {
    const accruals = await sql`
      select e.id, e.account_id, e.tenant_id, e.points, e.store_id
      from ledger_entries e
      where e.purchase_id = ${purchase.id} and e.entry_type = 'accrual'
        and not exists (
          select 1 from ledger_entries r
          where r.related_entry_id = e.id and r.entry_type = 'refund')`;
    for (const accrual of accruals) {
      if (!APPLY) {
        report.accrualRefunds.push({ doc: externalRef, entryId: accrual.id, points: accrual.points, planned: true });
        continue;
      }
      await sql.begin(async (tx) => {
        const [locked] = await tx`
          select * from ledger_entries where id = ${accrual.id} for update`;
        const [already] = await tx`
          select id from ledger_entries
          where related_entry_id = ${locked.id} and entry_type = 'refund' limit 1`;
        if (already) {
          report.accrualRefunds.push({ doc: externalRef, entryId: locked.id, skipped: 'already refunded' });
          return;
        }
        const [account] = await tx`
          select * from accounts where id = ${locked.account_id} for update`;
        if (account.balance_points < locked.points) {
          report.accrualRefunds.push({ doc: externalRef, entryId: locked.id, skipped: 'insufficient balance' });
          return;
        }
        const [refund] = await tx`
          insert into ledger_entries
            (account_id, tenant_id, entry_type, points, balance_before, balance_after,
             store_id, source, purchase_id, related_entry_id, reason)
          values
            (${locked.account_id}, ${locked.tenant_id}, 'refund', ${-locked.points},
             ${account.balance_points}, ${account.balance_points - locked.points},
             ${locked.store_id}, 'admin_panel', ${purchase.id}, ${locked.id},
             ${'Инцидент 2026-12-17: чек удалён из МойСклад, начисление отозвано'})
          returning id, balance_after`;
        await tx`
          update accounts set balance_points = ${refund.balance_after}, updated_at = now()
          where id = ${locked.account_id}`;
        await tx`
          insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details)
          values (${locked.tenant_id}, 'system', 'ledger.refund', 'ledger_entry', ${refund.id},
            ${JSON.stringify({ points: -locked.points, balanceAfter: refund.balance_after, reason: 'deleted MS receipt 2026-12-17' })}::jsonb)`;
        await tx`
          insert into outbox_events (event_type, payload)
          values ('points.refund',
            ${JSON.stringify({ tenantId: locked.tenant_id, accountId: locked.account_id, entryId: refund.id, points: -locked.points, balanceAfter: refund.balance_after })}::jsonb)`;
        // consumeSourceLotThenFifo (ledger.service.ts:2564): the refunded
        // entry's own lot first, then FIFO by expiry.
        let left = locked.points;
        const [sourceLot] = await tx`
          select * from point_lots where source_entry_id = ${locked.id} for update`;
        if (sourceLot && sourceLot.status === 'active' && sourceLot.remaining_points > 0) {
          const take = Math.min(sourceLot.remaining_points, left);
          left -= take;
          await tx`
            update point_lots set remaining_points = ${sourceLot.remaining_points - take}, updated_at = now()
            where id = ${sourceLot.id}`;
        }
        if (left > 0) {
          const lots = await tx`
            select * from point_lots
            where account_id = ${locked.account_id} and status = 'active' and remaining_points > 0
            order by expires_at asc, created_at asc for update`;
          for (const lot of lots) {
            if (left === 0) break;
            const take = Math.min(lot.remaining_points, left);
            left -= take;
            await tx`
              update point_lots set remaining_points = ${lot.remaining_points - take}, updated_at = now()
              where id = ${lot.id}`;
          }
        }
        if (left > 0) throw new Error(`lot consumption short by ${left} on entry ${locked.id}`);
        report.accrualRefunds.push({ doc: externalRef, entryId: locked.id, points: -locked.points, refunded: true });
      });
    }
    if (accruals.length === 0) {
      report.accrualRefunds.push({ doc: externalRef, purchaseId: purchase.id, note: 'no unrefunded accruals' });
    }
  }
}

/* ------------------------------------------------------------------ */
/* Invariant check: balance = Σ entries = Σ active lots per account    */
/* ------------------------------------------------------------------ */
const affected = await sql`
  select distinct a.id, a.balance_points
  from accounts a
  where a.id in (
    select account_id from ledger_entries
    where idempotency_key = ${`incident-20261217:redemption-cancel:${REAL_REDEMPTION_REQUEST_ID}`}
       or entry_type = 'refund' and created_at > '2026-12-17 12:00:00+00'
  )`;
for (const account of affected) {
  const [sums] = await sql`
    select coalesce(sum(points), 0)::int as entries from ledger_entries where account_id = ${account.id}`;
  const [lots] = await sql`
    select coalesce(sum(remaining_points), 0)::int as lots from point_lots
    where account_id = ${account.id} and status = 'active'`;
  report.invariant.push({
    account: account.id,
    balance: account.balance_points,
    entries: sums.entries,
    lots: lots.lots,
    ok: account.balance_points === sums.entries && account.balance_points === lots.lots,
  });
}

await sql.end();
console.log(JSON.stringify(report, null, 2));
const broken = report.invariant.filter((row) => !row.ok);
if (broken.length > 0) {
  console.error(`INVARIANT BROKEN for ${broken.length} account(s)`);
  process.exit(1);
}
