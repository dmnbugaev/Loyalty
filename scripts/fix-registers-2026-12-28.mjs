#!/usr/bin/env node
/**
 * Register reconciliation, 2026-12-28 (follow-up of the 2026-12-23 pass).
 *
 * The customer reported cash-register discrepancies in MoySklad. Diagnosis:
 *   1. Since 24.12 no store recorded any cash operations (внесения/изъятия),
 *      so every store's "Деньги в кассе" drawer counter accumulated its whole
 *      daily net cash (up to ~56k ₽ per store across both networks) while
 *      cashiers physically empty the drawer daily.
 *   2. The 27.12 acceptance run left 7 test documents in ProHook (agent
 *      «Приёмка Касса Тест», 2702 ₽ fake cash, no retail store) — night-time
 *      junk visible in the sales list.
 *
 * This script (confirmed-by-owner procedure, same as 2026-12-23):
 *   1. deletes the acceptance-test documents (guard: agent name must match);
 *   2. posts one cashout per store/day for 2026-12-24 .. 2026-12-27 with
 *      amount = day net cash (cash receipts − cash returns + ins − outs),
 *      expense item «Инкассация выручки», custom attribute «Точка».
 *      2026-12-28 is left open — the day is not closed yet.
 *
 * Run: node --env-file=.env scripts/fix-registers-2026-12-28.mjs [--dry]
 */
const MS = 'https://api.moysklad.ru/api/remap/1.2';
const DRY = process.argv.includes('--dry');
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
    await sleep(120);
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);
const TEST_AGENT = 'Приёмка Касса Тест';
const FROM = '2026-12-24 00:00:00';
const TO = '2026-12-28 00:00:00'; // 24..27 inclusive

const tenants = [
  { slug: 'prohook', token: process.env.MOYSKLAD_TOKEN_PROHOOK },
  { slug: 'bunker', token: process.env.MOYSKLAD_TOKEN_BUNKER },
];

// 27.12 acceptance junk: agent «Приёмка Касса Тест», prohook account only.
const TEST_DEMANDS = {
  prohook: [
    'a7a80946-0187-11f2-0a80-0f70004394eb',
    'a7d17b00-0187-11f2-0a80-0e4d00439631',
    '02f8231e-0188-11f2-0a80-06520044dcfd',
    '032431a7-0188-11f2-0a80-2232004370aa',
    '3360b69b-0188-11f2-0a80-1a4c0042513a',
    '3393eda7-0188-11f2-0a80-0dcd00434225',
  ],
  bunker: [],
};
const TEST_RETURNS = {
  prohook: ['341fc041-0188-11f2-0a80-0e4d0043ccfa'],
  bunker: [],
};

for (const { slug, token } of tenants) {
  if (!token) continue;
  console.log(`\n===== ${slug} =====`);

  // 1. acceptance-test documents
  for (const id of TEST_DEMANDS[slug] ?? []) {
    const { status, text } = await call(token, 'GET', `/entity/retaildemand/${id}`);
    if (status !== 200) {
      console.log(`ТЕСТ-ЧЕК ${id}: недоступен (HTTP ${status}) — пропущен`);
      continue;
    }
    const d = JSON.parse(text);
    const agentName = d.agent?.meta?.href?.split('/').pop();
    const agents = await listAll(token, 'counterparty', `name=${TEST_AGENT}`);
    if (agentName !== agents[0]?.id) {
      console.log(`ТЕСТ-ЧЕК ${d.name}: контрагент не «${TEST_AGENT}» — НЕ удаляю`);
      continue;
    }
    if (DRY) {
      console.log(`ТЕСТ-ЧЕК ${d.name} ${d.moment.slice(0, 16)} сумма ${money(d.sum)} — DELETE (dry)`);
      continue;
    }
    const del = await call(token, 'DELETE', `/entity/retaildemand/${id}`);
    console.log(`ТЕСТ-ЧЕК ${d.name} ${d.moment.slice(0, 16)} — удалён (HTTP ${del.status})`);
  }
  for (const id of TEST_RETURNS[slug] ?? []) {
    const { status, text } = await call(token, 'GET', `/entity/retailsalesreturn/${id}`);
    if (status !== 200) {
      console.log(`ТЕСТ-ВОЗВРАТ ${id}: недоступен (HTTP ${status}) — пропущен`);
      continue;
    }
    const r = JSON.parse(text);
    if (DRY) {
      console.log(`ТЕСТ-ВОЗВРАТ ${r.name} ${r.moment.slice(0, 16)} сумма ${money(r.sum)} — DELETE (dry)`);
      continue;
    }
    const del = await call(token, 'DELETE', `/entity/retailsalesreturn/${id}`);
    console.log(`ТЕСТ-ВОЗВРАТ ${r.name} ${r.moment.slice(0, 16)} — удалён (HTTP ${del.status})`);
  }

  // 2. cash-outs per store/day = net cash
  const stores = await listAll(token, 'retailstore');
  const names = new Map(stores.map((s) => [s.id, s.name]));
  const orgs = await listAll(token, 'organization');
  const org = orgs[0];
  if (!org) throw new Error(`${slug}: нет организации`);
  const expenseItems = await listAll(token, 'expenseitem');
  const item = expenseItems.find((i) => i.name === 'Инкассация выручки');
  if (!item) throw new Error(`${slug}: нет статьи «Инкассация выручки»`);
  let pointAttr = null;
  const attrs = await listAll(token, 'cashout/metadata/attributes');
  pointAttr = attrs.find((a) => a.name === 'Точка') ?? null;

  const demands = await listAll(token, 'retaildemand', `moment%3E=${FROM};moment%3C=${TO}`);
  const returns = await listAll(token, 'retailsalesreturn', `moment%3E=${FROM};moment%3C=${TO}`);
  const cashIns = await listAll(token, 'cashin', `moment%3E=${FROM};moment%3C=${TO}`);
  const cashOuts = await listAll(token, 'cashout', `moment%3E=${FROM};moment%3C=${TO}`);

  const net = new Map(); // storeId|day -> kopecks
  const add = (id, day, v) => net.set(`${id}|${day}`, (net.get(`${id}|${day}`) ?? 0) + v);
  for (const d of demands) {
    const id = d.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, d.moment.slice(0, 10), d.cashSum ?? 0);
  }
  for (const r of returns) {
    const id = r.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, r.moment.slice(0, 10), -(r.cashSum ?? 0));
  }
  for (const c of cashIns) {
    const id = c.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, c.moment.slice(0, 10), c.sum ?? 0);
  }
  for (const c of cashOuts) {
    const id = c.retailStore?.meta?.href?.split('/').pop();
    if (id) add(id, c.moment.slice(0, 10), -(c.sum ?? 0));
  }

  const batch = [];
  let total = 0;
  for (const [key, sum] of [...net.entries()].sort()) {
    if (sum <= 0) continue;
    const [storeId, day] = key.split('|');
    total += sum;
    const body = {
      organization: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
      agent: { meta: { href: `${MS}/entity/organization/${org.id}`, type: 'organization', mediaType: 'application/json' } },
      expenseItem: { meta: { href: `${MS}/entity/expenseitem/${item.id}`, type: 'expenseitem', mediaType: 'application/json' } },
      retailStore: { meta: { href: `${MS}/entity/retailstore/${storeId}`, type: 'retailstore', mediaType: 'application/json' } },
      sum,
      moment: `${day} 23:59:00`,
      description: 'Изъятие выручки (сверка касс Лоя, 2026-12-28)',
    };
    if (pointAttr) {
      body.attributes = [{ meta: { href: `${MS}/entity/cashout/metadata/attributes/${pointAttr.id}`, type: 'attributemetadata', mediaType: 'application/json' }, value: names.get(storeId) ?? storeId }];
    }
    batch.push({ storeName: names.get(storeId) ?? storeId, sum, body });
  }
  console.log(`К записи изъятий: ${batch.length} док., всего ${money(total)} (дни 24–27.12, день 28 не закрыт)`);
  for (const doc of batch) {
    console.log(`  ${doc.body.moment.slice(0, 10)} ${doc.storeName.slice(0, 30)} ${money(doc.sum)}`);
  }
  if (DRY) continue;

  for (let i = 0; i < batch.length; i += 100) {
    const chunk = batch.map((b) => b.body).slice(i, i + 100);
    const res = await call(token, 'POST', '/entity/cashout', chunk);
    if (res.status !== 200 && res.status !== 201) {
      console.log(`POST cashout chunk ${i}: HTTP ${res.status} ${res.text.slice(0, 300)}`);
      continue;
    }
    console.log(`Записано изъятий: ${i}..${i + chunk.length - 1} (HTTP ${res.status})`);
  }
}
console.log(DRY ? '\nDRY RUN — ничего не изменено' : '\nГотово');
