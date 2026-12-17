#!/usr/bin/env node
/**
 * Summarizes the 2026-12-17 receipt-restore plan JSON (produced by
 * scripts/restore-ms-receipts-incident.mjs) into a per-store report and a
 * drift CSV for the business review.
 *
 * Usage: node scripts/summarize-incident-restore.mjs <plan.json> <doc-store.csv>
 * The CSV is "documentId,store" exported from audit_logs (details->>'documentId',
 * details->>'storeId') — see the report step in the incident runbook.
 */
import { readFile, writeFile } from 'node:fs/promises';

const [, , planPath, mapPath] = process.argv;
if (!planPath || !mapPath) {
  console.error('usage: summarize-incident-restore.mjs <plan.json> <doc-store.csv>');
  process.exit(2);
}
const plan = JSON.parse(await readFile(planPath, 'utf8'));
const map = new Map();
for (const line of (await readFile(mapPath, 'utf8')).trim().split('\n')) {
  // Store names contain commas ("ул. Панченко, 4/5") — split on the FIRST comma only.
  const idx = line.indexOf(',');
  if (idx <= 0) continue;
  map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
}

const stores = new Map();
const drift = [];
for (const doc of plan.docs) {
  const docId = doc.doc.split('/')[1] ?? doc.doc;
  const store = map.get(docId) ?? 'unknown';
  if (!stores.has(store)) {
    stores.set(store, { docs: 0, restored: 0, restoredMinor: 0, alreadyRestored: 0, drift: 0, missing: 0, errors: 0 });
  }
  const row = stores.get(store);
  if (doc.error) row.errors += 1;
  for (const position of doc.positions) {
    if (position.status === 'restore') {
      row.restored += 1;
      row.restoredMinor += position.toMinor - position.fromMinor;
    } else if (position.status === 'already-restored') row.alreadyRestored += 1;
    else if (position.status === 'drift-skip') row.drift += 1;
    else if (position.status === 'missing') row.missing += 1;
  }
  if (doc.positions.some((p) => p.status === 'drift-skip')) {
    drift.push(
      `${doc.doc},${[...new Set(doc.positions.filter((p) => p.status === 'drift-skip').map((p) => Math.round(p.expectedAfterMinor) / 100 + '->' + Math.round(p.currentMinor) / 100))].join('; ')}`,
    );
  }
  if (row.restored > 0 || doc.error) row.docs += 1;
}

const lines = ['store,docs_with_changes,positions_restored,sum_restored_rub,positions_already_restored,positions_drift,positions_missing,doc_errors'];
for (const [store, row] of [...stores].sort((a, b) => b[1].restoredMinor - a[1].restoredMinor)) {
  lines.push(
    [
      `"${store}"`,
      row.docs,
      row.restored,
      (row.restoredMinor / 100).toFixed(2),
      row.alreadyRestored,
      row.drift,
      row.missing,
      row.errors,
    ].join(','),
  );
}
await writeFile('incident-restore-report.csv', `${lines.join('\n')}\n`);
await writeFile('incident-drift-receipts.csv', `doc,drift_positions_expected_vs_current\n${drift.join('\n')}\n`);
console.log(lines.join('\n'));
console.log(`\nfiles: incident-restore-report.csv, incident-drift-receipts.csv (${drift.length} drift docs)`);
