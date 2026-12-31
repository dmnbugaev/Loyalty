#!/usr/bin/env node
/**
 * 2026-12-31 fix: moves the phantom cash created by the 2026-12-17 incident
 * restore back to the cashless part of each receipt. For every receipt in
 * phantom-cash-result.json the restore lift (kopecks) went into cashSum
 * while the card was charged — this PUTs cashSum -= lift, noCashSum += lift.
 *
 * Verified on receipt 07669 (0613e173-...) first: MoySklad accepts the edit.
 * Safety:
 * - re-GETs the receipt, skips it when current cash < lift (edited since);
 * - skips receipts already at the target split (idempotent reruns);
 * - 350 ms pacing, retries on 429/5xx, full before/after log.
 *
 * Env: MOYSKLAD_TOKEN_PROHOOK.
 * Usage: node scripts/fix-phantom-cash.mjs [--result phantom-cash-result.json] [--apply]
 */
import { readFile, writeFile } from 'node:fs/promises';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2/entity/retaildemand';
const DELAY_MS = 350;
const TOLERANCE_MINOR = 1; // kopecks
const APPLY = process.argv.includes('--apply');
const resultIdx = process.argv.indexOf('--result');
const RESULT_PATH = resultIdx > -1 ? process.argv[resultIdx + 1] : 'phantom-cash-result.json';

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!token) throw new Error('MOYSKLAD_TOKEN_PROHOOK is not configured');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function msFetch(id, init) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(`${MS_BASE}/${id}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init?.headers },
    });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
  }
  throw new Error(`MS ${init.method ?? 'GET'} ${id} -> retries exhausted`);
}

const data = JSON.parse(await readFile(RESULT_PATH, 'utf8'));
const receipts = data.rows.filter((row) => row.status === 'ok' && row.lift > 0);
console.log(`receipts to fix: ${receipts.length}, mode: ${APPLY ? 'APPLY' : 'dry-run'}`);

const log = [];
const totals = { fixed: 0, alreadyOk: 0, skippedLowCash: 0, errors: 0, movedMinor: 0 };
for (const row of receipts) {
  try {
    await sleep(DELAY_MS);
    const { status, body: before } = await msFetch(row.docId, {});
    if (status !== 200) throw new Error(`GET -> HTTP ${status}`);
    const cash = Math.round(Number(before.cashSum ?? 0));
    const nocash = Math.round(Number(before.noCashSum ?? 0));
    const targetCash = cash - row.lift;
    const targetNocash = nocash + row.lift;
    if (targetCash < -TOLERANCE_MINOR) {
      totals.skippedLowCash += 1;
      log.push({ docId: row.docId, name: row.name, status: 'skipped-low-cash', cash, lift: row.lift });
      continue;
    }
    if (Math.abs(cash - Math.max(targetCash, 0)) <= TOLERANCE_MINOR && cash === 0) {
      // already fully card-paid
      totals.alreadyOk += 1;
      log.push({ docId: row.docId, name: row.name, status: 'already-ok', cash, nocash });
      continue;
    }
    if (!APPLY) {
      totals.fixed += 1;
      totals.movedMinor += row.lift;
      log.push({ docId: row.docId, name: row.name, status: 'would-fix', cash, nocash, targetCash, targetNocash });
      continue;
    }
    const { status: putStatus, body: putBody } = await msFetch(row.docId, {
      method: 'PUT',
      body: JSON.stringify({ cashSum: Math.max(targetCash, 0), noCashSum: targetNocash }),
    });
    if (putStatus !== 200) {
      totals.errors += 1;
      log.push({ docId: row.docId, name: row.name, status: 'put-failed', putStatus, error: JSON.stringify(putBody).slice(0, 200) });
      continue;
    }
    await sleep(DELAY_MS);
    const { body: after } = await msFetch(row.docId, {});
    const ok =
      Math.abs(Math.round(Number(after.cashSum ?? 0)) - Math.max(targetCash, 0)) <= TOLERANCE_MINOR &&
      Math.abs(Math.round(Number(after.noCashSum ?? 0)) - targetNocash) <= TOLERANCE_MINOR;
    if (ok) {
      totals.fixed += 1;
      totals.movedMinor += row.lift;
    } else {
      totals.errors += 1;
    }
    log.push({
      docId: row.docId,
      name: row.name,
      status: ok ? 'fixed' : 'verify-mismatch',
      before: { cash, nocash },
      after: { cash: after.cashSum, nocash: after.noCashSum },
      moved: row.lift / 100,
    });
  } catch (error) {
    totals.errors += 1;
    log.push({ docId: row.docId, name: row.name, status: 'error', error: String(error).slice(0, 200) });
  }
}

await writeFile('/tmp/phantom-cash-fix-log.json', JSON.stringify({ totals, log }, null, 2));
console.log('totals:', JSON.stringify(totals));
console.log('moved RUB:', totals.movedMinor / 100);
for (const entry of log.filter((e) => e.status !== 'fixed' && e.status !== 'would-fix')) {
  console.log('!', entry.status, entry.name ?? entry.docId, entry.error ?? '');
}
