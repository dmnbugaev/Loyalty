#!/usr/bin/env node
/**
 * Read-only: find retail receipts (both tenants) where `updated` is much
 * later than `moment` — signs of retroactive edits (loyalty patches,
 * incident restores, manual edits). Prints per receipt: store, moment,
 * updated, delta, sums, and whether positions carry a discount.
 *
 * Usage: node --env-file=.env scripts/diag-patched-receipts.mjs [from] [to]
 */
const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };
const FROM = process.argv[2] ?? '2026-12-16 00:00:00';
const TO = process.argv[3] ?? '2026-12-20 00:00:00';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function msFetch(slug, path) {
  const token = process.env[slugTokenEnv[slug]];
  if (!token) throw new Error(`${slugTokenEnv[slug]} is not configured`);
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(`${MS_BASE}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MS GET ${path} -> HTTP ${response.status}: ${body.slice(0, 150)}`);
    }
    return response.json();
  }
  throw new Error('retries exhausted');
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

for (const slug of Object.keys(slugTokenEnv)) {
  console.log(`===== ${slug}: patched receipts ${FROM} .. ${TO} =====`);
  let rows = [];
  let offset = 0;
  for (;;) {
    const page = await msFetch(slug, `/entity/retaildemand?offset=${offset}&limit=100&filter=moment>=${FROM};moment<=${TO}`);
    rows.push(...(page.rows ?? []));
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  const patched = [];
  for (const d of rows) {
    const deltaMin = (new Date(d.updated) - new Date(d.moment)) / 60000;
    if (deltaMin > 2) patched.push({ d, deltaMin });
  }
  patched.sort((a, b) => a.d.updated.localeCompare(b.d.updated));
  console.log(`total receipts: ${rows.length}, patched (>2 min): ${patched.length}`);
  for (const { d, deltaMin } of patched) {
    const store = d.retailStore?.name ?? d.store?.name ?? '?';
    console.log(
      `${d.updated.slice(5, 16)} | +${deltaMin.toFixed(0)} мин | ${store.slice(0, 26)} | ${d.name} | сумма ${money(d.sum)} нал ${money(d.cashSum)} / безнал ${money(d.noCashSum)} | agent: ${d.agent?.name?.slice(0, 24) ?? '—'}`,
    );
  }
}
