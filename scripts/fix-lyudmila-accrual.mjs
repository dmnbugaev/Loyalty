#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): the receipt 01571 (Ilyinskaya square,
 * 1300 RUB, buyer Lyudmila) was not accrued — the POS created the
 * counterparty without the bonus-program flag, so the intake skipped it
 * terminally and the poller cursor moved past the window. Enable the flag,
 * touch the receipt (its UPDATE re-enters the intake through the webhook
 * or the next poller pass) and verify the ledger anchor appears.
 * Run: node --env-file=.env scripts/fix-lyudmila-accrual.mjs --apply
 * (dry-run by default).
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const CP_ID = 'f49f203d-fab2-11f1-0a80-0539000914c1';
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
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
    return r.status === 204 ? null : r.json();
  }
  throw new Error('429 exhausted');
}

const cp = await ms(`/entity/counterparty/${CP_ID}`);
console.log('counterparty:', cp.name, 'phone=', cp.phone || cp.actualMobilePhone, 'bonusProgram=', cp.bonusProgram);

const digits = (cp.actualMobilePhone || cp.phone || '').replace(/\D/g, '');
const normalized = digits.startsWith('8') && digits.length === 11 ? `7${digits.slice(1)}` : digits.length === 10 ? `7${digits}` : digits;
const existing = await sql`
  select m.id, m.phone, a.balance_points
  from members m join tenants t on t.id = m.tenant_id
  left join accounts a on a.member_id = m.id
  where t.slug = 'prohook' and right(m.phone, 10) = ${digits.slice(-10)}
  limit 3`;
console.log('existing members by phone tail:', JSON.stringify(existing));

if (cp.bonusProgram === true) {
  console.log('bonusProgram already on');
} else {
  if (!APPLY) {
    console.log('DRY-RUN: would PATCH counterparty bonusProgram=true');
  } else {
    await ms(`/entity/counterparty/${CP_ID}`, { method: 'PUT', body: JSON.stringify({ ...cp, bonusProgram: true }) });
    console.log('PATCHed counterparty bonusProgram=true');
  }
}

// Find the receipt 01571 at Ilyinskaya square around 10:18
const list = await ms('/entity/retaildemand?filter=moment%3E=2026-12-18%2010:15:00;moment%3C=2026-12-18%2010:22:00&limit=10');
const receipt = list.rows.find((r) => r.agent?.meta?.href?.includes(CP_ID));
if (!receipt) throw new Error('receipt 01571 not found');
console.log('receipt:', receipt.name, receipt.moment, 'sum=', receipt.sum, 'id=', receipt.id);

const anchor = await sql`
  select 1 from ledger_entries
  where idempotency_key = ${`moysklad:retaildemand:${receipt.id}`} limit 1`;
if (anchor.length > 0) {
  console.log('already accrued — no receipt touch needed');
} else if (!APPLY) {
  console.log('DRY-RUN: would PATCH receipt description to re-trigger the intake');
} else {
  const stamp = new Date().toISOString().slice(11, 19);
  const base = (receipt.description || '').replace(/\s*\(Лоя [\d:]+\)$/, '');
  const description = `${base} (Лоя ${stamp})`;
  await ms(`/entity/retaildemand/${receipt.id}`, { method: 'PUT', body: JSON.stringify({ ...receipt, description }) });
  console.log('PATCHed receipt description — UPDATE re-enters the intake');

  for (let i = 0; i < 10; i++) {
    await sleep(6000);
    const done = await sql`
      select l.points, l.created_at from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${receipt.id}`} limit 1`;
    if (done.length > 0) {
      console.log('ACCRUED:', done[0].points, 'pts at', done[0].created_at);
      await sql.end();
      process.exit(0);
    }
    console.log('waiting for intake...', (i + 1) * 6, 's');
  }
  console.log('NOT accrued yet — check webhook/poller logs');
}

await sql.end();
