#!/usr/bin/env node
/**
 * Second worker pass for enable-prohook-bonus.mjs, running the SAME range
 * from the END: the main run walks offset 0 → N, this one walks N → 0, so
 * they meet in the middle and the whole account is covered in half the
 * time. PATCH on an already-flagged counterparty is a harmless no-op, so
 * overlap between the two passes is safe. Only counterparties that do not
 * have the flag yet are collected, then patched with 6 workers.
 * Run: node --env-file=.env scripts/enable-prohook-bonus-tail.mjs --apply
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

const total = await ms('/entity/counterparty?limit=1');
const size = total.meta?.size ?? 0;
console.log('total counterparties:', size);

// Walk pages from the end, collect ids without the flag yet
const ids = [];
for (let offset = Math.floor(size / 100) * 100; offset >= 0; offset -= 100) {
  const page = await ms(`/entity/counterparty?limit=100&offset=${offset}`);
  for (const row of page.rows ?? []) {
    if (row.bonusProgram !== true) ids.push(row.id);
  }
  if (ids.length > 0 && ids.length % 500 === 0) console.log(`collected ${ids.length} unflagged so far (offset ${offset})`);
  await sleep(120);
}
console.log('unflagged from the tail:', ids.length);

if (ids.length === 0) {
  console.log('nothing to patch — tail already flagged');
  process.exit(0);
}
if (!APPLY) {
  console.log('DRY-RUN: would PATCH', ids.length, 'counterparties');
  process.exit(0);
}

const WORKERS = 6;
let cursor = 0;
let done = 0;
let failed = 0;
async function worker(id) {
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
          console.error('FAILED', cpId, error.message);
          break;
        }
        await sleep(attempt * 2000);
      }
    }
    await sleep(140);
  }
}
await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i)));
console.log('done:', done, 'failed:', failed, 'of', ids.length);
process.exit(0);
