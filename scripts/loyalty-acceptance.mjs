/**
 * Живая приёмка LoyaltyAPI на проде (запуск на сервере: node scripts/loyalty-acceptance.mjs).
 *
 * Полный цикл «как у Тейки» на тестовом покупателе и позициях ИСКЛЮЧИТЕЛЬНО
 * из категории «Ароматизаторы»:
 *   регистрация → поиск → баланс → чек-начисление → чек-списание (recalc +
 *   проведение) → возврат с компенсацией. Каждый шаг печатает PASS/FAIL.
 *
 * Побочный эффект: тестовый покупатель + 2 чека МС + 1 возврат МС (документы
 * остаются в МойСклад как след приёмки) и ~9 б. кешбэка на тестовом балансе.
 */
import { readFileSync } from "fs";

const env = readFileSync(".env", "utf8");
const read = (key) => {
  const m = env.match(new RegExp(`^${key}=(.*)$`, "m"));
  return m ? m[1].trim().replace(/^"|"$/g, "") : "";
};

const MS_TOKEN = read("MOYSKLAD_TOKEN_PROHOOK");
const LOYALTY_KEY = read("LOYALTY_API_KEY_PROHOOK");
const DB_URL = read("DATABASE_URL");
// ProHook's public base moved to loyalty.dmbugaev.ru (24.12.2026); override
// with LOYALTY_ACCEPTANCE_BASE if the move is reverted or a stage is tested.
const BASE =
  process.env.LOYALTY_ACCEPTANCE_BASE?.replace(/\/$/, "") ||
  "https://loyalty.dmbugaev.ru/v1/ms-loyalty/prohook";
const MS = "https://api.moysklad.ru/api/remap/1.2";
const RETAIL_STORE_ID = "039efecd-dcdd-11f0-0a80-02d0000ffcda"; // Алексеевская 7б
const WAREHOUSE_ID = "daf69365-dcdc-11f0-0a80-1670000fb2d6"; // ул. Алексеевская, 7б
const PHONE = "79964145002";

process.on("unhandledRejection", (e) => {
  console.error("UNHANDLED:", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});

const results = [];
const pass = (name, ok, extra = "") =>
  results.push({ name, ok, extra: extra.slice(0, 220) });

const msH = {
  Authorization: `Bearer ${MS_TOKEN}`,
  Accept: "application/json;charset=utf-8",
  "Content-Type": "application/json",
};
const loyH = {
  Authorization: `Bearer ${LOYALTY_KEY}`,
  "Lognex-Discount-API-Auth-Token": LOYALTY_KEY,
  "Content-Type": "application/json",
  Accept: "application/json",
};

const ms = async (path, init) => {
  const r = await fetch(MS + path, { headers: msH, ...init });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : {} };
};
const loy = async (path, init) => {
  const r = await fetch(BASE + path, { headers: loyH, ...init });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : {} };
};

/* --- 0. Ароматизатор с остатком --- */
const assortmentSearch = await ms(
  `/entity/product?filter=name=${encodeURIComponent("Ароматизатор CandyLab")}&limit=5`,
);
const product = (assortmentSearch.json.rows ?? []).find(
  (a) => a.name === "Ароматизатор CandyLab",
);
pass(
  "ароматизатор найден в МС",
  Boolean(product),
  product ? `${product.id} ${product.name}` : JSON.stringify(assortmentSearch.json).slice(0, 200),
);
if (!product) {
  console.log("СТОП: без ароматизатора приёмка невозможна");
  await new Promise((resolve) => setTimeout(resolve, 300));
  process.exitCode = 1;
  process.exit(1);
}

/* --- 0a. Тестовый контрагент МС (покупатель) --- */
const TEST_PHONE = PHONE;
let testCp = (await ms(`/entity/counterparty?search=${TEST_PHONE}&limit=5`)).json.rows?.[0];
if (!testCp) {
  const created = await ms("/entity/counterparty", {
    method: "POST",
    body: JSON.stringify({ name: "Приёмка Касса Тест", phone: TEST_PHONE, actualMobilePhone: TEST_PHONE }),
  });
  testCp = created.json;
}
pass("тестовый контрагент МС", Boolean(testCp?.id), `${testCp?.id} ${testCp?.name}`);
const TEST_CP_ID = testCp.id;

/* --- 0b. Смена на точке (активная или новая) --- */
const shifts = await ms(`/entity/retailshift?limit=25&sort=moment%20desc`);
let shift = (shifts.json.rows ?? []).find(
  (s) => !s.closedMoment && String(s.retailStore?.meta?.href ?? "").includes(RETAIL_STORE_ID),
);
if (!shift) {
  const orgs = await ms("/entity/organization");
  const created = await ms("/entity/retailshift", {
    method: "POST",
    body: JSON.stringify({
      name: `ПРИЁМКА-СМЕНА-${Date.now()}`,
      organization: {
        meta: { href: `${MS}/entity/organization/${orgs.json.rows[0].id}`, mediaType: "application/json" },
      },
      retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, type: "retailstore", mediaType: "application/json" } },
      store: { meta: { href: `${MS}/entity/store/${WAREHOUSE_ID}`, type: "store", mediaType: "application/json" } },
    }),
  });
  shift = created.json;
}
pass("смена на точке", Boolean(shift?.id), shift?.name ?? "");

/* --- 1. Регистрация покупателя через LoyaltyAPI --- */
const reg = await loy("/counterparty", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    meta: { href: `${MS}/entity/counterparty/${TEST_CP_ID}`, id: TEST_CP_ID },
    phone: TEST_PHONE,
    name: "Приёмка Касса Тест",
  }),
});
pass("регистрация покупателя (POST /counterparty)", reg.status === 201 || reg.status === 200, `HTTP ${reg.status} ${JSON.stringify(reg.json).slice(0, 150)}`);

/* --- 2. Поиск --- */
const search = await loy(`/counterparty?search=${PHONE}&retailStoreId=${RETAIL_STORE_ID}`);
const row = (search.json.rows ?? [])[0];
pass(
  "поиск по телефону находит участника",
  search.status === 200 && Boolean(row?.id),
  row ? `id=${row.id} name=${row.name} balance=${row.bonusBalance ?? "?"}` : "rows пусто",
);
if (!row) process.exit(1);
const memberId = row.id;

/* --- 3. Баланс --- */
const detail = await loy("/counterparty/detail", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    meta: { href: `${MS}/entity/counterparty/${memberId}`, id: memberId },
    phone: PHONE,
  }),
});
const balance0 = detail.json?.bonusProgram?.agentBonusBalance;
pass("баланс читается (POST /counterparty/detail)", detail.status === 200 && Number.isFinite(balance0), `баланс ${balance0}`);

/* --- 4. Чек-начисление: ПА-1, 2×350 = 700 ₽ --- */
const orgs = await ms("/entity/organization");
const demandBody = (name, positions) => JSON.stringify({
  name,
  organization: { meta: { href: `${MS}/entity/organization/${orgs.json.rows[0].id}`, type: "organization", mediaType: "application/json" } },
  agent: { meta: { href: `${MS}/entity/counterparty/${TEST_CP_ID}`, type: "counterparty", mediaType: "application/json" } },
  store: { meta: { href: `${MS}/entity/store/${WAREHOUSE_ID}`, type: "store", mediaType: "application/json" } },
  retailShift: { meta: { href: `${MS}/entity/retailshift/${shift.id}`, type: "retailshift", mediaType: "application/json" } },
  retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, type: "retailstore", mediaType: "application/json" } },
  positions,
});
const sale1 = await ms("/entity/retaildemand", {
  method: "POST",
  body: demandBody("ПА-1", [
    { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, type: "product", mediaType: "application/json" } }, quantity: 2, price: 35000 },
  ]),
});
pass("чек ПА-1 создан (700 ₽)", sale1.status === 200, `HTTP ${sale1.status} ${JSON.stringify(sale1.json).slice(0, 200)}`);
const sale1Id = sale1.json.id;

const recalc1 = await loy("/retaildemand/recalc", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 2, price: 350.0 },
    ],
  }),
});
const earn = recalc1.json?.bonusProgram?.bonusValueToEarn;
pass(
  "recalc EARNING: кешбэк-превью посчитано",
  recalc1.status === 200 && Number.isFinite(earn) && earn > 0,
  `bonusValueToEarn=${earn} балансAfter=${recalc1.json?.bonusProgram?.agentBonusBalanceAfter}`,
);

const finalize1 = await loy("/retaildemand", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    name: "ПА-1",
    moment: new Date().toISOString(),
    meta: { href: `${MS}/entity/retaildemand/${sale1Id}`, id: sale1Id },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 2, price: 350.0 },
    ],
    bonusProgram: { bonusValueToSpend: 0, bonusValueToEarn: earn ?? 0 },
    cashSum: 700.0,
    noCashSum: 0,
  }),
});
pass("проведение ПА-1 (POST /retaildemand)", finalize1.status === 201, `HTTP ${finalize1.status} ${JSON.stringify(finalize1.json).slice(0, 150)}`);

const balanceAfterEarn = await loy("/counterparty/detail", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    meta: { href: `${MS}/entity/counterparty/${memberId}`, id: memberId },
    phone: PHONE,
  }),
});
const bal1 = balanceAfterEarn.json?.bonusProgram?.agentBonusBalance;
pass("начисление зачислено на баланс", Number(bal1) > Number(balance0), `${balance0} → ${bal1}`);

/* --- 5. Чек-списание: ПА-2, 1×350, списываем всё заработанное --- */
const sale2 = await ms("/entity/retaildemand", {
  method: "POST",
  body: demandBody("ПА-2", [
    { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, type: "product", mediaType: "application/json" } }, quantity: 1, price: 35000 },
  ]),
});
pass("чек ПА-2 создан (350 ₽)", sale2.status === 200, `HTTP ${sale2.status} ${JSON.stringify(sale2.json).slice(0, 200)}`);
const sale2Id = sale2.json.id;

const recalc2 = await loy("/retaildemand/recalc", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 1, price: 350.0 },
    ],
    bonusProgram: { transactionType: "SPENDING", preferredBonusToSpend: bal1 },
  }),
});
const spend = recalc2.json?.bonusProgram?.bonusValueToSpend;
const spendPos = (recalc2.json?.positions ?? [])[0];
pass(
  "recalc SPENDING: списание в пределах мин-цены",
  recalc2.status === 200 && Number(spend) > 0,
  `bonusValueToSpend=${spend} discountedPrice=${spendPos?.discountedPrice} discount%=${spendPos?.discountPercent}`,
);
pass(
  "recalc SPENDING: чек со списанием не начисляет (ADR 0028)",
  recalc2.status === 200 && Number(recalc2.json?.bonusProgram?.bonusValueToEarn) === 0,
  `bonusValueToEarn=${recalc2.json?.bonusProgram?.bonusValueToEarn} receiptExtra=${recalc2.json?.bonusProgram?.receiptExtraInfo}`,
);

/* --- 5b. Частичное списание (ADR 0028): сумма кассира меньше максимума --- */
const recalc2max = await loy("/retaildemand/recalc", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 1, price: 350.0 },
    ],
    bonusProgram: { transactionType: "SPENDING" },
  }),
});
const maxSpend = Number(recalc2max.json?.bonusProgram?.bonusValueToSpend);
pass(
  "recalc SPENDING без preferredBonusToSpend: максимум по спецификации",
  recalc2max.status === 200 && Number.isFinite(maxSpend) && maxSpend >= 0,
  `max bonusValueToSpend=${maxSpend}`,
);

const partialWanted = Math.max(1, Math.floor(maxSpend / 2));
const recalc2p = await loy("/retaildemand/recalc", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 1, price: 350.0 },
    ],
    bonusProgram: { transactionType: "SPENDING", preferredBonusToSpend: partialWanted },
  }),
});
pass(
  "recalc SPENDING частично: сгорает ровно введённая кассиром сумма",
  recalc2p.status === 200 && Number(recalc2p.json?.bonusProgram?.bonusValueToSpend) === partialWanted,
  `preferred=${partialWanted} → bonusValueToSpend=${recalc2p.json?.bonusProgram?.bonusValueToSpend} (баланс ${recalc2p.json?.bonusProgram?.agentBonusBalance})`,
);
pass(
  "recalc SPENDING частично: начисления тоже нет (ADR 0028)",
  Number(recalc2p.json?.bonusProgram?.bonusValueToEarn) === 0,
  `bonusValueToEarn=${recalc2p.json?.bonusProgram?.bonusValueToEarn}`,
);

/* --- 5c. Касса вносит скидку из recalc в документ МС (как РМК) --- */
const demandPatched = await ms(`/entity/retaildemand/${sale2Id}?expand=positions`, { method: "GET" });
const demandPosition = demandPatched.json?.positions?.rows?.[0];
const patchPercent = Math.round((spendPos?.discountPercent ?? 0) * 100) / 100;
const positionPut = demandPosition
  ? await ms(`/entity/retaildemand/${sale2Id}/positions/${demandPosition.id}`, {
      method: "PUT",
      body: JSON.stringify({
        assortment: { meta: { href: `${MS}/entity/product/${product.id}`, type: "product", mediaType: "application/json" } },
        quantity: 1,
        price: 35000,
        discount: patchPercent,
      }),
    })
  : null;
pass(
  "скидка внесена в документ МС (PUT позиции, как РМК)",
  Boolean(positionPut) && positionPut.status === 200,
  `discount=${patchPercent}% HTTP ${positionPut?.status ?? "нет позиции"} ${JSON.stringify(positionPut?.json ?? {}).slice(0, 120)}`,
);

const finalize2 = await loy("/retaildemand", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    name: "ПА-2",
    moment: new Date().toISOString(),
    meta: { href: `${MS}/entity/retaildemand/${sale2Id}`, id: sale2Id },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 1, price: 350.0 },
    ],
    bonusProgram: { bonusValueToSpend: spend ?? 0, bonusValueToEarn: recalc2.json?.bonusProgram?.bonusValueToEarn ?? 0 },
    cashSum: 35000 - Math.round((spend ?? 0) * 100),
    noCashSum: 0,
  }),
});
pass("проведение ПА-2 со списанием (POST /retaildemand)", finalize2.status === 201, `HTTP ${finalize2.status} ${JSON.stringify(finalize2.json).slice(0, 150)}`);

const balanceAfterSpend = await loy("/counterparty/detail", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    meta: { href: `${MS}/entity/counterparty/${memberId}`, id: memberId },
    phone: PHONE,
  }),
});
const bal2 = balanceAfterSpend.json?.bonusProgram?.agentBonusBalance;
pass("списание списано с баланса", Number(bal2) < Number(bal1), `${bal1} → ${bal2}`);

/* --- 6. Возврат ПА-2 через LoyaltyAPI --- */
const ret = await ms("/entity/retailsalesreturn", {
  method: "POST",
  body: JSON.stringify({
    name: "ПА-ВОЗВРАТ",
    organization: { meta: { href: `${MS}/entity/organization/${orgs.json.rows[0].id}`, type: "organization", mediaType: "application/json" } },
    agent: { meta: { href: `${MS}/entity/counterparty/${TEST_CP_ID}`, type: "counterparty", mediaType: "application/json" } },
    store: { meta: { href: `${MS}/entity/store/${WAREHOUSE_ID}`, type: "store", mediaType: "application/json" } },
    retailShift: { meta: { href: `${MS}/entity/retailshift/${shift.id}`, type: "retailshift", mediaType: "application/json" } },
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, type: "retailstore", mediaType: "application/json" } },
    demand: { meta: { href: `${MS}/entity/retaildemand/${sale2Id}`, type: "retaildemand", mediaType: "application/json" } },
    cashSum: 35000 - Math.round((spend ?? 0) * 100),
    noCashSum: 0,
    positions: [
      // Возврат идёт по фактической цене чека: та же скидка, что внесена в
      // ПА-2, иначе сумма документа не сойдётся с cashSum (412 от МС).
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, type: "product", mediaType: "application/json" } }, quantity: 1, price: 35000, discount: patchPercent },
    ],
  }),
});
pass("возвратный документ МС создан", ret.status === 200, `HTTP ${ret.status} ${JSON.stringify(ret.json).slice(0, 200)}`);

const retCall = await loy("/retailsalesreturn", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    name: "ПА-ВОЗВРАТ",
    moment: new Date().toISOString(),
    meta: { href: `${MS}/entity/retailsalesreturn/${ret.json?.id ?? ""}`, id: ret.json?.id ?? "" },
    demand: { meta: { href: `${MS}/entity/retaildemand/${sale2Id}`, id: sale2Id } },
    agent: { meta: { id: memberId, type: "counterparty" }, id: memberId },
    positions: [
      { assortment: { meta: { href: `${MS}/entity/product/${product.id}`, id: product.id, type: "product", idType: "native" } }, quantity: 1, price: 350.0 },
    ],
    cashSum: 35000 - Math.round((spend ?? 0) * 100),
    noCashSum: 0,
  }),
});
pass("возврат обработан Лоей (POST /retailsalesreturn)", retCall.status === 201, `HTTP ${retCall.status} ${JSON.stringify(retCall.json).slice(0, 150)}`);

const balanceAfterReturn = await loy("/counterparty/detail", {
  method: "POST",
  body: JSON.stringify({
    retailStore: { meta: { href: `${MS}/entity/retailstore/${RETAIL_STORE_ID}`, id: RETAIL_STORE_ID, type: "retailstore" } },
    meta: { href: `${MS}/entity/counterparty/${memberId}`, id: memberId },
    phone: PHONE,
  }),
});
const bal3 = balanceAfterReturn.json?.bonusProgram?.agentBonusBalance;
pass(
  "возврат вернул списанные баллы",
  Number(bal3) > Number(bal2),
  `${bal2} → ${bal3} (ожидаем ~${Number(bal2) + Number(spend ?? 0)})`,
);

/* --- Отчёт --- */
console.log("\n=== ОТЧЁТ ПРИЁМКИ LoyaltyAPI ===");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} | ${r.name}${r.extra ? " | " + r.extra : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`ИТОГО: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
// Дать stdout (pipe SSH) успеть вытекнуть до выхода — иначе вывод обрезается.
await new Promise((resolve) => setTimeout(resolve, 300));
process.exitCode = failed > 0 ? 1 : 0;
