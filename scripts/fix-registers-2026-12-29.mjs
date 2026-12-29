#!/usr/bin/env node
/**
 * Register reconciliation v2, 2026-12-29. Follows MS support guidance:
 * the retail drawer counter ("Деньги в кассе") is driven by retaildrawer
 * payments bound to retail shifts — entity retaildrawercashout with
 * retailShift + employee agent — NOT cashout (расходный ордер, non-retail).
 *
 * Steps per tenant (prohook, bunker):
 *   1. delete the cashout documents posted on 2026-12-28 (description
 *      «Изъятие выручки (сверка касс Лоя, 2026-12-28)») — they never bind
 *      to retail stores and don't affect the drawer counter;
 *   2. for every closed retail shift 2026-12-24..27 post a
 *      retaildrawercashout of shift.proceedsCash (+ day-level delta of the
 *      day net cash vs the sum of shift proceeds, applied to the last shift
 *      of the day), moment = shift closeDate, agent = shift owner employee.
 *
 * Run: node --env-file=.env scripts/fix-registers-2026-12-29.mjs [--dry] [YYYY-MM-DD HH:MM] [YYYY-MM-DD HH:MM]
 * (optional args: FROM / TO shift moments; default 2026-12-24 .. 2026-12-28)
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const DRY = process.argv.includes('--dry');
const dateArgs = process.argv.filter((a) => /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(token, method, path, body) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      const response = await fetch(`${MS}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json;charset=utf-8' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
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

async function listAll(token, entity, filter, expand) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const { status, text } = await call(token, 'GET', `/entity/${entity}?offset=${offset}&limit=100${filter ? `&filter=${filter}` : ''}${expand ? `&expand=${expand}` : ''}`);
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
const OLD_DESC = 'Изъятие выручки (сверка касс Лоя, 2026-12-28)';
const NEW_PREFIX = 'Выплата выручки (сверка касс Лоя';
const NEW_DESC = `${NEW_PREFIX}, ${new Date().toISOString().slice(0, 10)})`;
const FROM = dateArgs[0] ?? '2026-12-24 00:00:00';
const TO = dateArgs[1] ?? '2026-12-28 00:00:00';

const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];

for (const { slug, token } of tenants) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);

  // 1. remove yesterday's non-binding cashouts
  const oldCashouts = await listAll(token, 'cashout', `moment%3E=2026-12-24 00:00:00`);
  const ours = oldCashouts.filter((c) => c.description === OLD_DESC);
  console.log(`Старых cashout 24–27.12 с описанием сверки: ${ours.length} (всего cashout в окне: ${oldCashouts.length})`);
  for (const c of ours) {
    if (DRY) { console.log(`  DEL cashout ${c.name} ${c.moment.slice(0, 10)} ${money(c.sum)} (dry)`); continue; }
    const res = await call(token, 'DELETE', `/entity/cashout/${c.id}`);
    if (res.status !== 200) console.log(`  DEL FAIL ${c.name}: HTTP ${res.status} ${res.text.slice(0, 150)}`);
  }
  if (!DRY) console.log(`Удалено cashout: ${ours.length}`);

  // 2. shifts + day net cash
  const shifts = await listAll(token, 'retailshift', `moment%3E=${FROM};moment%3C=${TO}`, 'retailStore');
  const demands = await listAll(token, 'retaildemand', `moment%3E=${FROM};moment%3C=${TO}`);
  const returns = await listAll(token, 'retailsalesreturn', `moment%3E=${FROM};moment%3C=${TO}`);
  const cashIns = await listAll(token, 'cashin', `moment%3E=${FROM};moment%3C=${TO}`);
  // skip shifts that already carry one of our payouts (rerun safety)
  const priorPayouts = await listAll(token, 'retaildrawercashout', `moment%3E=${FROM};moment%3C=${TO}`);
  const alreadyPaid = new Set(
    priorPayouts.filter((p) => p.description?.startsWith(NEW_PREFIX)).map((p) => p.retailShift?.meta?.href?.split('/').pop()),
  );
  const skipped = shifts.filter((s) => alreadyPaid.has(s.id)).length;
  if (skipped) console.log(`Смен с нашей выплатой уже есть (пропускаются): ${skipped}`);
  const shiftsTodo = shifts.filter((s) => !alreadyPaid.has(s.id));

  // day net cash per store|day (cash receipts − cash returns + ins)
  const net = new Map();
  const add = (id, day, v) => net.set(`${id}|${day}`, (net.get(`${id}|${day}`) ?? 0) + v);
  for (const d of demands) { const id = d.retailStore?.meta?.href?.split('/').pop(); if (id) add(id, d.moment.slice(0, 10), d.cashSum ?? 0); }
  for (const r of returns) { const id = r.retailStore?.meta?.href?.split('/').pop(); if (id) add(id, r.moment.slice(0, 10), -(r.cashSum ?? 0)); }
  for (const c of cashIns) { const id = c.retailStore?.meta?.href?.split('/').pop(); if (id) add(id, c.moment.slice(0, 10), c.sum ?? 0); }

  // group shifts by store|day, ordered by moment
  const byStoreDay = new Map();
  for (const s of shiftsTodo) {
    const storeId = s.retailStore?.meta?.href?.split('/').pop();
    if (!storeId) { console.log(`Смена ${s.id} без точки — пропущена`); continue; }
    const k = `${storeId}|${s.moment.slice(0, 10)}`;
    (byStoreDay.get(k) ?? byStoreDay.set(k, []).get(k)).push(s);
  }

  const batch = [];
  let deltaCount = 0;
  for (const [k, dayShifts] of [...byStoreDay.entries()].sort()) {
    const [storeId, day] = k.split('|');
    dayShifts.sort((a, b) => a.moment.localeCompare(b.moment));
    const dayNet = net.get(k) ?? 0;
    const shiftSum = dayShifts.reduce((a, s) => a + (s.proceedsCash ?? 0), 0);
    const delta = dayNet - shiftSum;
    if (Math.abs(delta) > 1) deltaCount += 1;
    dayShifts.forEach((s, idx) => {
      let amount = (s.proceedsCash ?? 0) + (idx === dayShifts.length - 1 ? delta : 0);
      amount = Math.round(amount);
      if (amount <= 0) return;
      batch.push({
        storeId,
        storeName: s.retailStore?.name ?? storeId,
        day,
        shiftName: s.name ?? s.id,
        amount,
        body: {
          organization: { meta: { href: s.organization?.meta?.href ?? '', type: 'organization', mediaType: 'application/json' } },
          agent: { meta: { href: s.owner?.meta?.href ?? '', type: 'employee', mediaType: 'application/json' } },
          retailShift: { meta: { href: `${MS}/entity/retailshift/${s.id}`, type: 'retailshift', mediaType: 'application/json' } },
          sum: amount,
          moment: (s.closeDate ?? s.moment).replace(' 00:00:00.000', ' 23:59:00'),
          description: NEW_DESC,
        },
      });
    });
  }
  console.log(`К записи выплат: ${batch.length} док. по ${byStoreDay.size} точкам/дням; дней с расхождением нетто≠сумма смен: ${deltaCount}`);
  let total = 0;
  for (const b of batch) total += b.amount;
  console.log(`Итого выплат: ${money(total)} ₽`);
  for (const b of batch.slice(0, 8)) console.log(`  ${b.day} ${b.storeName.slice(0, 28)} смена ${b.shiftName} ${money(b.amount)}`);
  if (batch.length > 8) console.log(`  … ещё ${batch.length - 8}`);

  if (DRY) continue;
  let ok = 0;
  for (const b of batch) {
    const res = await call(token, 'POST', '/entity/retaildrawercashout', b.body);
    if (res.status === 200 || res.status === 201) ok += 1;
    else console.log(`FAIL ${b.day} ${b.storeName.slice(0, 24)}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  }
  console.log(`Записано выплат: ${ok}/${batch.length}`);
}
console.log(DRY ? '\nDRY RUN — ничего не изменено' : '\nГотово');
