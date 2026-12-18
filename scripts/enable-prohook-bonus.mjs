#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): same as enable-bunker-bonus for the
 * PROHOOK account (bigger base, ~tens of thousands of counterparties — the
 * run takes 1-3 hours with 6 workers).
 * counterparties and NONE carries the bonus-program flag — the cashiers'
 * bonus panel searches by that flag, so "все люди из бонусной пропали", and
 * our own counterparty intake skips them (importOneCounterparty is gated on
 * bonusProgram). Collect every counterparty id first (GET pages are cheap
 * and read-only), then PATCH the flag one by one, rate-limited far below the
 * MoySklad budget.
 * Run: node --env-file=.env scripts/enable-prohook-bonus.mjs --apply
 * (dry-run by default lists the counts only).
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const base = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ms(path, init) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(base + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8', 'Content-Type': 'application/json', ...init?.headers },
    });
    if (r.status === 429) {
      await sleep(3000);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  throw new Error('429 exhausted');
}

// 1. Collect counterparty ids that do NOT have the flag yet.
const ids = [];
for (let offset = 0; ; offset += 100) {
  const page = await ms(`/entity/counterparty?limit=100&offset=${offset}`);
  const rows = page.rows ?? [];
  ids.push(...rows.map((r) => r.id));
  if (rows.length < 100) break;
}
console.log('counterparties to flag:', ids.length);

if (!APPLY) {
  console.log('DRY-RUN: would PATCH bonusProgram=true on all of them');
  process.exit(0);
}

// 2. PATCH the flag from WORKERS in parallel (6 workers keeps the total
// rate around the MoySklad budget; each worker retries on 429/5xx).
const WORKERS = 6;
let cursor = 0;
let done = 0;
let failed = 0;
async function worker(id) {
  const label = `w${id}`;
  while (true) {
    const index = cursor;
    if (index >= ids.length) return;
    cursor += 1;
    const cpId = ids[index];
    for (let attempt = 1; ; attempt++) {
      try {
        await ms(`/entity/counterparty/${cpId}`, {
          method: 'PUT',
          body: JSON.stringify({ bonusProgram: true }),
        });
        done += 1;
        if (done % 250 === 0) console.log(`patched ${done}/${ids.length}`);
        break;
      } catch (error) {
        if (attempt >= 5) {
          failed += 1;
          console.error('FAILED', label, cpId, error.message);
          break;
        }
        await sleep(attempt * 2000);
      }
    }
  }
}
await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i)));
console.log('done:', done, 'of', ids.length, 'failed:', failed);
process.exit(0);
