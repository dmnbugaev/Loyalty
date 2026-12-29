#!/usr/bin/env node
/**
 * ROLLBACK 2026-12-29: delete every retaildrawercashout created by the
 * loyalty reconciliation (description starts with
 * «Выплата выручки (сверка касс Лоя»), restoring the retail drawer
 * counters ("Деньги в кассе") to their pre-reconciliation state.
 *
 * The drawer counter turned out to reflect REAL cash sitting in the
 * drawers (cashiers kept accumulating holiday cash without recording
 * withdrawals), so the payouts described money that never left the
 * drawer — they must be removed.
 *
 * Run: node --env-file=.env scripts/rollback-drawer-payouts-2026-12-29.mjs [--dry]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const DRY = process.argv.includes('--dry');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PREFIX = 'Выплата выручки (сверка касс Лоя';

async function call(token, method, path) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const response = await fetch(`${MS}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(attempt * 3000);
        continue;
      }
      return { status: response.status, text: await response.text() };
    } catch {
      await sleep(attempt * 3000);
    }
  }
  return { status: 0, text: 'retries exhausted' };
}

async function listAll(token, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { status, text } = await call(token, 'GET', `/entity/${entity}?offset=${offset}&limit=100${filter ? `&filter=${filter}` : ''}`);
    if (status !== 200) throw new Error(`HTTP ${status} on ${entity}: ${text.slice(0, 200)}`);
    const page = JSON.parse(text);
    rows.push(...(page.rows ?? []));
    offset += page.meta?.limit ?? 100;
    if (offset >= (page.meta?.size ?? 0)) break;
    await sleep(200);
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

for (const [slug, token] of [
  ['prohook', process.env.MOYSKLAD_TOKEN_PROHOOK],
  ['bunker', process.env.MOYSKLAD_TOKEN_BUNKER],
]) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);
  const all = await listAll(token, 'retaildrawercashout');
  const ours = all.filter((c) => c.description?.startsWith(PREFIX));
  console.log(`Наших выплат с описанием «${PREFIX}…»: ${ours.length}, сумма ${money(ours.reduce((a, c) => a + (c.sum ?? 0), 0))} ₽`);
  const byDay = new Map();
  for (const c of ours) {
    const k = c.moment.slice(0, 10);
    byDay.set(k, (byDay.get(k) ?? 0) + (c.sum ?? 0));
  }
  for (const [k, v] of [...byDay.entries()].sort()) console.log(`  ${k}: ${money(v)}`);
  if (DRY) { console.log('DRY — ничего не удалено'); continue; }
  let ok = 0;
  for (const c of ours) {
    const res = await call(token, 'DELETE', `/entity/retaildrawercashout/${c.id}`);
    if (res.status === 200) ok += 1;
    else console.log(`FAIL ${c.name} ${c.moment.slice(0, 16)}: HTTP ${res.status} ${res.text.slice(0, 150)}`);
  }
  console.log(`Удалено: ${ok}/${ours.length}`);
}
console.log(DRY ? '\nDRY RUN — ничего не изменено' : '\nГотово');
