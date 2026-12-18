#!/usr/bin/env node
/**
 * Read-write probe (2026-12-18): can the Bunker MS account store
 * counterparty.bonusPoints through the API? For the prohook account the
 * field silently ignored API writes (ADR 0026), but Bunker has an ACTIVE
 * MoySklad bonus program ("Бонусная программа (баллы)", 6d8de650) — with a
 * program attached the field may persist, and the cashier panel shows it.
 * Writes 123 to the probe counterparty, reads back, then restores.
 * Run: node --env-file=.env scripts/test-bunker-bonuspoints.mjs --apply
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
const token = process.env.MOYSKLAD_TOKEN_BUNKER;
const base = 'https://api.moysklad.ru/api/remap/1.2';
// Auto-pick the most recently updated counterparty of the Bunker account
const first = await ms('/entity/counterparty?limit=1&order=updated,desc');
const CP_ID = first.rows[0].id;

async function ms(path, init) {
  const r = await fetch(base + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8', 'Content-Type': 'application/json', ...init?.headers },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const cp = await ms(`/entity/counterparty/${CP_ID}`);
console.log('probe counterparty:', cp.name, 'bonusPoints=', cp.bonusPoints, 'bonusProgram=', cp.bonusProgram?.meta?.href?.slice(-40) ?? null);

if (!APPLY) {
  console.log('DRY-RUN: would write bonusPoints=123, read back, restore');
  await sql.end();
  process.exit(0);
}

await ms(`/entity/counterparty/${CP_ID}`, { method: 'PUT', body: JSON.stringify({ ...cp, bonusPoints: 123 }) });
const after = await ms(`/entity/counterparty/${CP_ID}`);
console.log('after write: bonusPoints=', after.bonusPoints);

const stored = Number(after.bonusPoints ?? -1) === 123;
console.log(stored ? 'RESULT: bonusPoints STORED — the cashier panel can show Loya balances' : 'RESULT: bonusPoints IGNORED by MoySklad (same as prohook)');

await ms(`/entity/counterparty/${CP_ID}`, { method: 'PUT', body: JSON.stringify({ ...cp, bonusPoints: cp.bonusPoints ?? 0 }) });
console.log('restored original value:', cp.bonusPoints ?? 0);
await sql.end();
