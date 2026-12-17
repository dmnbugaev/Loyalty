#!/usr/bin/env node
/**
 * 2026-12-17 incident remediation: restores MoySklad receipt sums that the
 * promotion/redemption auto-patch (ADR 0027) rewrote on 2026-12-16 while
 * cashiers collected the full amount ("День рождения" -10% without the
 * birthday condition, "Картриджи -50р от 2шт", redemptions, ...).
 *
 * Source of truth: audit_logs events (promotion.discount_applied /
 * redemption.discount_applied) — each carries the per-position effective
 * price BEFORE the first patch (beforeMinor) and after the last one
 * (afterMinor). The base position `price` was never touched, so restoring
 * the original state = writing back the discount percent that maps price →
 * min(beforeMinor) across all events for that position.
 *
 * Safety:
 * - dry-run by default; --apply writes PATCHes;
 * - a position whose CURRENT effective price differs from the audit's
 *   afterMinor beyond PRICE_TOLERANCE_MINOR (1 kop) is skipped — somebody
 *   edited the receipt after us (manual cashier discount, return, ...);
 * - a position already back at the target is counted as restored-ok;
 * - missing documents / positions are reported, never guessed.
 *
 * Env: DATABASE_URL, MOYSKLAD_TOKEN_PROHOOK, MOYSKLAD_TOKEN_BUNKER.
 * Usage:
 *   node scripts/restore-ms-receipts-incident.mjs --plan incident-restore-plan.json
 *   node scripts/restore-ms-receipts-incident.mjs --plan incident-restore-plan.json --apply
 */
import { writeFile } from 'node:fs/promises';
import postgres from 'postgres';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2/entity';
const SINCE = process.env.RESTORE_SINCE ?? '2026-12-16 00:00:00+00';
const TOLERANCE_MINOR = 1; // PRICE_TOLERANCE_MINOR, discount-engine.ts
const MS_DELAY_MS = 350; // stay far below the MoySklad rate limit
const APPLY = process.argv.includes('--apply');
const PLAN_PATH_IDX = process.argv.indexOf('--plan');
const PLAN_PATH =
  PLAN_PATH_IDX > -1 ? process.argv[PLAN_PATH_IDX + 1] : 'incident-restore-plan.json';

const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function msFetch(slug, path, init) {
  const envName = slugTokenEnv[slug];
  const token = process.env[envName];
  if (!token) throw new Error(`${envName} is not configured`);
  const url = `${MS_BASE}${path}`;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init?.headers },
    });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MS ${init?.method ?? 'GET'} ${path} -> HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return response.json();
  }
  throw new Error(`MS ${init?.method ?? 'GET'} ${path} -> retries exhausted`);
}

/** Same math as discountPercentForTarget (discount-engine.ts). */
function discountPercentForTarget(priceMinor, targetMinor) {
  if (priceMinor <= 0) return null;
  const clamped = Math.min(Math.max(targetMinor, 0), priceMinor);
  return Math.round(((priceMinor - clamped) / priceMinor) * 100 * 1e6) / 1e6;
}

const sql = postgres(process.env.DATABASE_URL, { prepare: false });

const events = await sql`
  select a.created_at, t.slug, a.action, a.details
  from audit_logs a
  join tenants t on t.id = a.tenant_id
  where a.action in ('promotion.discount_applied', 'redemption.discount_applied')
    and a.created_at > ${SINCE}
  order by a.created_at asc
`;
await sql.end();

/** docKey -> positionId -> { targetMinor, lastAfterMinor, events[] } */
const docs = new Map();
for (const event of events) {
  const details = event.details ?? {};
  const docKey = `${event.slug}:${details.entity}:${details.documentId}`;
  if (!docs.has(docKey)) docs.set(docKey, { slug: event.slug, entity: details.entity, docId: details.documentId, positions: new Map(), eventCount: 0 });
  const doc = docs.get(docKey);
  doc.eventCount += 1;
  for (const position of details.positions ?? []) {
    const current = doc.positions.get(position.positionId) ?? {
      targetMinor: Number.POSITIVE_INFINITY,
      lastAfterMinor: null,
      events: [],
    };
    // Events are ordered by created_at: the earliest beforeMinor is the
    // original effective price; the last afterMinor is what the receipt
    // should look like right now (guards against post-patch edits).
    current.targetMinor = Math.min(current.targetMinor, position.beforeMinor);
    current.lastAfterMinor = position.afterMinor;
    current.events.push({
      at: event.created_at,
      action: event.action,
      beforeMinor: position.beforeMinor,
      afterMinor: position.afterMinor,
    });
    doc.positions.set(position.positionId, current);
  }
}

const report = { mode: APPLY ? 'apply' : 'dry-run', docs: [], totals: { documents: docs.size, positions: 0, toRestore: 0, alreadyRestored: 0, skippedDrift: 0, missingPositions: 0, errors: 0, discountRestoredMinor: 0 } };

for (const doc of docs.values()) {
  const entry = {
    doc: `${doc.slug}:${doc.entity}/${doc.docId}`,
    eventCount: doc.eventCount,
    positions: [],
    error: null,
  };
  try {
    await sleep(MS_DELAY_MS);
    const fetched = await msFetch(doc.slug, `/${doc.entity}/${doc.docId}?expand=positions`);
    const rows = fetched.positions?.rows ?? [];
    const byId = new Map(rows.map((row) => [row.id, row]));
    let docChanged = false;
    for (const [positionId, plan] of doc.positions) {
      report.totals.positions += 1;
      const row = byId.get(positionId);
      if (!row) {
        report.totals.missingPositions += 1;
        entry.positions.push({ positionId, status: 'missing' });
        continue;
      }
      const priceMinor = Math.round(Number(row.price ?? 0));
      const discountRaw = Number(row.discount ?? 0);
      const currentMinor = Math.round(priceMinor * (1 - (Number.isFinite(discountRaw) ? discountRaw : 0) / 100));
      if (Math.abs(currentMinor - plan.lastAfterMinor) > TOLERANCE_MINOR) {
        if (Math.abs(currentMinor - plan.targetMinor) <= TOLERANCE_MINOR) {
          report.totals.alreadyRestored += 1;
          entry.positions.push({ positionId, status: 'already-restored' });
        } else {
          report.totals.skippedDrift += 1;
          entry.positions.push({
            positionId,
            status: 'drift-skip',
            expectedAfterMinor: plan.lastAfterMinor,
            currentMinor,
            priceMinor,
          });
        }
        continue;
      }
      const restorePercent = discountPercentForTarget(priceMinor, plan.targetMinor);
      if (restorePercent === null) {
        report.totals.skippedDrift += 1;
        entry.positions.push({ positionId, status: 'no-percent', priceMinor, targetMinor: plan.targetMinor });
        continue;
      }
      report.totals.toRestore += 1;
      report.totals.discountRestoredMinor += currentMinor - plan.targetMinor;
      entry.positions.push({
        positionId,
        status: 'restore',
        priceMinor,
        fromMinor: currentMinor,
        toMinor: plan.targetMinor,
        discount: restorePercent,
      });
      if (APPLY) {
        await sleep(MS_DELAY_MS);
        await msFetch(doc.slug, `/${doc.entity}/${doc.docId}/positions/${positionId}`, {
          // MoySklad positions accept PUT only (PATCH answers HTTP 405) —
          // same as patchSalePosition in moysklad.client.ts.
          method: 'PUT',
          body: JSON.stringify({ discount: restorePercent }),
        });
        docChanged = true;
      }
    }
    if (APPLY && docChanged) {
      await sleep(MS_DELAY_MS);
      const fresh = await msFetch(doc.slug, `/${doc.entity}/${doc.docId}`);
      entry.sumAfterMinor = Math.round(Number(fresh.sum ?? 0));
    }
  } catch (error) {
    report.totals.errors += 1;
    entry.error = String(error).slice(0, 300);
  }
  report.docs.push(entry);
}

await writeFile(PLAN_PATH, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      mode: report.mode,
      documents: report.totals.documents,
      positions: report.totals.positions,
      toRestore: report.totals.toRestore,
      alreadyRestored: report.totals.alreadyRestored,
      skippedDrift: report.totals.skippedDrift,
      missingPositions: report.totals.missingPositions,
      errors: report.totals.errors,
      discountRestoredRub: Math.round(report.totals.discountRestoredMinor) / 100,
      plan: PLAN_PATH,
    },
    null,
    2,
  ),
);
const drift = report.docs.filter((doc) => doc.positions.some((p) => p.status === 'drift-skip'));
if (drift.length > 0) {
  console.log(`drift-skip docs (${drift.length}):`);
  for (const doc of drift) console.log(`  ${doc.doc}`);
}
const errored = report.docs.filter((doc) => doc.error);
if (errored.length > 0) {
  console.log(`errored docs (${errored.length}):`);
  for (const doc of errored) console.log(`  ${doc.doc}: ${doc.error}`);
}
