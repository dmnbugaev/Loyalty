#!/usr/bin/env node
/**
 * Read-only drawer residual verification: per retail shift,
 * proceedsCash − retaildrawercashout(shift) + retaildrawercashin(shift).
 * Aggregates the residual across all shifts in the optional moment window
 * (default: everything before 2026-12-24, i.e. the pre-reconciliation era).
 *
 * Usage: node --env-file=.env scripts/verify-drawer-residual.mjs [<from> <to>]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listAll(token, entity, filter, expand) {
  const rows = [];
  let offset = 0;
  for (;;) {
    let page = null;
    for (let a = 1; a <= 10; a += 1) {
      try {
        const r = await fetch(`${MS}/entity/${entity}?offset=${offset}&limit=100${filter ? `&filter=${filter}` : ''}${expand ? `&expand=${expand}` : ''}`, {
          headers: { Authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' },
        });
        if (r.status === 429 || r.status >= 500) {
          await sleep(a * 2000);
          continue;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status} on ${entity}: ${(await r.text()).slice(0, 150)}`);
        page = await r.json();
        break;
      } catch (e) {
        if (e.message?.startsWith('HTTP')) throw e;
        await sleep(a * 2000);
        if (a === 10) throw new Error(`${entity}: retries exhausted at offset ${offset}`);
      }
    }
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
    await sleep(250);
  }
  return rows;
}

const args = process.argv.slice(2).filter((a) => /^\d{4}-\d{2}-\d{2}/.test(a));
const FROM = args[0];
const TO = args[1];
const filter = [FROM && `moment%3E=${FROM}`, TO && `moment%3C=${TO}`].filter(Boolean).join(';') || null;

for (const [slug, token] of [
  ['prohook', process.env.MOYSKLAD_TOKEN_PROHOOK],
  ['bunker', process.env.MOYSKLAD_TOKEN_BUNKER],
]) {
  if (!token) continue;
  const shifts = await listAll(token, 'retailshift', filter, 'retailStore');
  const outs = await listAll(token, 'retaildrawercashout', filter);
  const ins = await listAll(token, 'retaildrawercashin', filter);
  const payoutsByShift = new Map();
  for (const p of outs) {
    const sid = p.retailShift?.meta?.href?.split('/').pop();
    if (sid) payoutsByShift.set(sid, (payoutsByShift.get(sid) ?? 0) + (p.sum ?? 0));
  }
  const insByShift = new Map();
  for (const p of ins) {
    const sid = p.retailShift?.meta?.href?.split('/').pop();
    if (sid) insByShift.set(sid, (insByShift.get(sid) ?? 0) + (p.sum ?? 0));
  }
  let residual = 0;
  let bad = 0;
  for (const s of shifts) {
    const r = (s.proceedsCash ?? 0) - (payoutsByShift.get(s.id) ?? 0) + (insByShift.get(s.id) ?? 0);
    residual += r;
    if (r > 10000) bad += 1;
  }
  console.log(`[${slug}] смен ${shifts.length}, выплат ${outs.length}, внесений ${ins.length}; остаток: ${(residual / 100).toFixed(2)} ₽; смен с остатком >100 ₽: ${bad}`);
}
