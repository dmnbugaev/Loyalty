#!/usr/bin/env node
/**
 * Accrual-base compensation for the 2026-12-16..17 phantom-discount incident
 * (ProHook): the loyalty accruals of those receipts were computed on the
 * discounted sum, while the MoySklad receipts (and the money actually taken
 * at the till) were later restored to the full price. This brings the ledger
 * in line with the real money:
 *   - purchases.amount_minor is corrected to the MoySklad sum;
 *   - a compensating positive adjustment (related_entry_id → the accrual,
 *     fresh expirable lot, audit + outbox, idempotency key) adds the missing
 *     points, recomputed from the accrual's own rule_snapshot on the full
 *     sum (percent promos scale with the base, fixed ones do not change).
 *
 * Mirrors scripts/remediate-incident-ledger.mjs (adjustment pattern, part A)
 * and src/ledger/rules-engine.ts computeAccrualPoints (floor rounding).
 *
 * Env: DATABASE_URL (writes when --apply). Usage:
 *   node scripts/compensate-accrual-bases-2026-12-23.mjs            # plan
 *   node scripts/compensate-accrual-bases-2026-12-23.mjs --apply
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false });

const MS = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let a = 1; a <= 6; a += 1) {
      const response = await fetch(`${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(a * 2000);
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} on ${entity}`);
      page = await response.json();
      break;
    }
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

// Same math as src/ledger/rules-engine.ts computeAccrualPoints.
function percentPoints(amountMinor, percent, rounding = 'floor') {
  const numerator = BigInt(amountMinor) * BigInt(percent);
  const hundredths = numerator / 100n;
  let points;
  switch (rounding) {
    case 'ceil':
      points = (hundredths + 99n) / 100n;
      break;
    case 'round':
      points = (hundredths + 50n) / 100n;
      break;
    default:
      points = hundredths / 100n;
  }
  return Number(points);
}

// Moscow fixed UTC+3, same as src/ledger/period.ts.
function periodOfMoscow(date) {
  const msk = new Date(date.getTime() + 3 * 3600_000);
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, '0')}`;
}
function periodEndExclusiveMoscow(period, plusMonths) {
  const [year, month] = period.split('-').map(Number);
  const total = year * 12 + (month - 1) + plusMonths + 1;
  return new Date(Date.UTC(Math.floor(total / 12), (total % 12) + 1 - 1, 1) - 3 * 3600_000);
}

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const demands = await listAll(token, 'retaildemand', 'filter=moment>=2026-12-16 00:00:00;moment<=2026-12-18 00:00:00');
const msByUuid = new Map(demands.map((d) => [d.id, d]));

const purchases = await sql`
  select pu.id, pu.external_ref, pu.amount_minor, pu.member_id, pu.purchased_at,
         m.first_name, m.last_name, a.id as account_id, a.balance_points
  from purchases pu
  join members m on m.id = pu.member_id
  join accounts a on a.member_id = pu.member_id and a.tenant_id = pu.tenant_id
  where pu.purchased_at >= '2026-12-16' and pu.purchased_at < '2026-12-18'
    and pu.external_ref like 'ms:retaildemand:%'`;

const report = [];
let totalExtra = 0;
let corrected = 0;
for (const p of purchases) {
  const docId = p.external_ref.split(':').pop();
  const demand = msByUuid.get(docId);
  if (!demand) continue;
  const msSum = demand.sum ?? 0;
  if (msSum === Number(p.amount_minor)) continue;
  if (msSum < Number(p.amount_minor)) {
    report.push({ ref: p.external_ref, note: `МС сумма МЕНЬШЕ БД (${money(msSum)} < ${money(p.amount_minor)}) — вручную` });
    continue;
  }

  const entries = await sql`
    select id, account_id, points, rule_snapshot, tenant_id, store_id
    from ledger_entries
    where purchase_id = ${p.id} and entry_type = 'accrual' and points > 0
      and not exists (
        select 1 from ledger_entries r
        where r.related_entry_id = ledger_entries.id and r.entry_type = 'adjustment')
    order by created_at`;
  if (entries.length === 0) {
    report.push({ ref: p.external_ref, note: `нет accrual-проводок; сумма БД ${money(p.amount_minor)} → МС ${money(msSum)}` });
    continue;
  }

  // Recompute every accrual component of the receipt on the full (MS) sum.
  let correctTotal = 0;
  let actualTotal = 0;
  const entryExtras = [];
  let unsupported = false;
  for (const entry of entries) {
    const snapshot = entry.rule_snapshot ?? {};
    let correct = 0;
    if (snapshot.ruleType === 'tiered_cashback' || snapshot.parameters?.ruleType === 'tiered_cashback') {
      const pct = snapshot.cashback?.cashbackPercent ?? snapshot.parameters?.basePercent;
      if (pct === undefined) {
        unsupported = true;
        break;
      }
      correct = percentPoints(msSum, pct);
    } else if (Array.isArray(snapshot.promotions) && snapshot.promotions.length > 0) {
      for (const promo of snapshot.promotions) {
        const params = promo.parameters ?? {};
        if (params.percent !== undefined) {
          correct += percentPoints(msSum, params.percent, params.rounding ?? 'floor');
        } else if (params.points !== undefined) {
          correct += params.points;
        } else {
          unsupported = true;
        }
      }
    } else {
      unsupported = true;
    }
    if (unsupported) break;
    actualTotal += entry.points;
    correctTotal += correct;
    entryExtras.push({ entryId: entry.id, correct, extra: correct - entry.points });
  }
  if (unsupported) {
    report.push({ ref: p.external_ref, note: 'неизвестный тип акции в снапшоте — вручную' });
    continue;
  }
  const extra = correctTotal - actualTotal;
  corrected += 1;
  totalExtra += extra;
  report.push({
    ref: p.external_ref,
    member: [p.first_name, p.last_name].filter(Boolean).join(' '),
    db: money(p.amount_minor),
    ms: money(msSum),
    accrued: actualTotal,
    correct: correctTotal,
    extra,
  });

  if (!APPLY) continue;
  await sql`update purchases set amount_minor = ${msSum} where id = ${p.id}`;
  if (extra === 0) continue;
  // Single adjustment per purchase; related to the first accrual entry.
  const idempotencyKey = `incident-20261217:accrual-base:${p.id}`;
  const [existing] = await sql`
    select id from ledger_entries where idempotency_key = ${idempotencyKey} limit 1`;
  if (existing) continue;
  const entry = entries[0];

  await sql.begin(async (tx) => {
    const [account] = await tx`
      select * from accounts where id = ${entry.account_id} for update`;
    const [adjustment] = await tx`
      insert into ledger_entries
        (account_id, tenant_id, entry_type, points, balance_before, balance_after,
         store_id, source, purchase_id, related_entry_id, reason, rule_snapshot, idempotency_key)
      values
        (${entry.account_id}, ${entry.tenant_id}, 'adjustment', ${extra},
         ${account.balance_points}, ${account.balance_points + extra},
         ${entry.store_id}, 'admin_panel', ${p.id}, ${entry.id},
         ${'Инцидент 2026-12-17: начисление по скидочной сумме, чек МойСклад восстановлен до полной цены — доначисление по фактической сумме'},
         ${JSON.stringify({ kind: 'accrual_base_compensation', purchaseId: p.id, msSum, previousAmountMinor: p.amount_minor })}::jsonb,
         ${idempotencyKey})
      returning id, balance_after`;
    await tx`
      update accounts set balance_points = ${adjustment.balance_after}, updated_at = now()
      where id = ${entry.account_id}`;
    await tx`
      update purchases set amount_minor = ${msSum}
      where id = ${p.id}`;
    await tx`
      insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details)
      values (${entry.tenant_id}, 'system', 'ledger.adjustment', 'ledger_entry', ${adjustment.id},
        ${JSON.stringify({ points: extra, balanceAfter: adjustment.balance_after, reason: 'incident accrual-base compensation' })}::jsonb)`;
    await tx`
      insert into outbox_events (event_type, payload)
      values ('points.adjustment',
        ${JSON.stringify({ tenantId: entry.tenant_id, accountId: entry.account_id, entryId: adjustment.id, points: extra, balanceAfter: adjustment.balance_after })}::jsonb)`;
    const period = periodOfMoscow(new Date(p.purchased_at));
    await tx`
      insert into point_lots
        (tenant_id, account_id, source_entry_id, earned_period, expires_at,
         original_points, remaining_points, status)
      values (${entry.tenant_id}, ${entry.account_id}, ${adjustment.id}, ${period},
        ${periodEndExclusiveMoscow(period, 2)}, ${extra}, ${extra}, 'active')`;
  });
}

console.log(`Проанализировано чеков 16-17.12: ${purchases.length}, с расхождением: ${corrected}, суммарное доначисление: ${totalExtra} б.`);
for (const row of report) {
  console.log(
    row.note
      ? `ВНИМАНИЕ ${row.ref}: ${row.note}`
      : `${row.ref} ${row.member}: БД ${row.db} → МС ${row.ms}, начислено ${row.accrued} → должно ${row.correct} (+${row.extra})`,
  );
}

if (APPLY) {
  // Invariant: balance = Σ entries = Σ active lots per affected account
  const affected = await sql`
    select distinct account_id from ledger_entries
    where idempotency_key like 'incident-20261217:accrual-base:%'`;
  let broken = 0;
  for (const { account_id: accountId } of affected) {
    const [sums] = await sql`
      select coalesce(sum(points), 0)::int as entries from ledger_entries where account_id = ${accountId}`;
    const [lots] = await sql`
      select coalesce(sum(remaining_points), 0)::int as lots from point_lots
      where account_id = ${accountId} and status = 'active'`;
    const [account] = await sql`
      select balance_points from accounts where id = ${accountId}`;
    const ok = account.balance_points === sums.entries && account.balance_points === lots.lots;
    if (!ok) {
      broken += 1;
      console.error(`INVARIANT BROKEN account ${accountId}: balance ${account.balance_points}, entries ${sums.entries}, lots ${lots.lots}`);
    }
  }
  if (broken > 0) process.exit(1);
  console.log(`Инвариант балансов: ОК (${affected.length} счетов)`);
}
await sql.end();
console.log(APPLY ? 'Применено' : 'PLAN (dry) — ничего не изменено');
