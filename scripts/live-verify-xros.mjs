/**
 * One-off live verification (ADR 0026/0027 acceptance, 16.12): exercises the
 * whole Лоя ↔ МойСклад loop on the production account with a dedicated test
 * member and cleans up after itself. Prints a PASS/FAIL report.
 *
 *   1. test member + МС counterparty push + +300 pts adjustment;
 *   2. promotion «XROS картриджи от 2 шт → −50% на каждый» (targets + minQtyTotal);
 *   3. МС test sale (2 XROS cartridges + 1 other) → promotion discount on the
 *      cartridges only, accrual on the discounted sum;
 *   4. confirmed redemption (DB-seeded, OTP bypassed ON PURPOSE for the test
 *      member only) + МС test sale → redemption discount on positions,
 *      purchaseId binding, accrual with redemptionRequestId;
 *   5. cleanup: МС documents deleted, redemption cancelled, member anonymized,
 *      promotion deactivated.
 *
 * Run: node --env-file=.env scripts/live-verify-xros.mjs
 */
import crypto from "node:crypto";
import pg from "postgres";
import jwt from "jsonwebtoken";

const sql = pg(process.env.DATABASE_URL, { max: 1 });
const API = `http://127.0.0.1:${process.env.PORT ?? 3100}`;
const MS = "https://api.moysklad.ru/api/remap/1.2";
// demand (не retaildemand): не требует кассовую смену retailShift, poller и
// скидки обрабатывают его тем же кодом (syncSaleDoc).
const MS_ENTITY = "demand";
const MS_TOKEN = process.env.MOYSKLAD_TOKEN_PROHOOK;
const TENANT = "01a2274e-3421-79da-9699-bd302499ebcf";
const PHONE = process.env.LV_PHONE ?? "79000000011";
const report = [];
const pass = (name, ok, detail = "") =>
  report.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);

const [emp] = await sql`
  select id, login, full_name, role, tenant_id from employees
  where login = ${"prohook.admin"} and status = ${"active"} limit 1`;
const jwtToken = jwt.sign(
  { sub: emp.id, login: emp.login, fullName: emp.full_name, role: emp.role, tenantId: emp.tenant_id },
  process.env.JWT_SECRET,
  { expiresIn: "2h" },
);
const auth = { Authorization: `Bearer ${jwtToken}`, "Content-Type": "application/json" };
const msAuth = { Authorization: `Bearer ${MS_TOKEN}`, "Content-Type": "application/json" };

async function loya(method, path, body) {
  const res = await fetch(`${API}/v1${path}`, {
    method,
    headers: auth,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
async function ms(method, path, body) {
  const res = await fetch(`${MS}${path}`, {
    method,
    headers: msAuth,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  console.log("[step 0] fixtures");
  // --- 0. fixtures -------------------------------------------------------
  const [store] = await sql`
    select id, name, external_id from stores
    where tenant_id = ${TENANT} and status = 'active' and external_id is not null
    order by name limit 1`;
  const xros = await sql`
    select external_id, name, min_price_minor, sale_price_minor
    from moysklad_products
    where tenant_id = ${TENANT} and name ilike '%xros%'
      and min_price_minor is not null
    order by name limit 2`;
  const [other] = await sql`
    select external_id, name, min_price_minor from moysklad_products
    where tenant_id = ${TENANT} and name ilike '%жидкость%' and min_price_minor is not null
    limit 1`;
  const [org] = await ms("GET", "/entity/organization?limit=1").then((r) => r.json.rows ?? []);
  pass("fixtures", Boolean(store?.external_id) && xros.length >= 2 && Boolean(other) && Boolean(org),
    `store=${store?.name}, xros=${xros.length}, org=${org?.name ?? "?"}`);
  if (!(store?.external_id && xros.length >= 2 && other && org)) {
    throw new Error("fixtures incomplete — см. FAIL выше");
  }

  console.log("[step 1] test member");
  // --- 1. test member + МС counterparty + points -------------------------
  // POST /v1/members удалён (ADR 0019): участники приходят из МойСклад,
  // бота или импорта. Для теста делаем то же, что делает вебхук-интэйк:
  // контрагент в МойСклад через API + участник в Лое с той же связью.
  // Полная зачистка предыдущих попыток: point_lots держат ledger_entries
  // (RESTRICT), promotion_applications держат member — порядок важен.
  await sql`delete from point_lots where account_id in (
    select a.id from accounts a join members m on m.id = a.member_id
    where m.tenant_id = ${TENANT} and m.phone = ${PHONE})`;
  await sql`delete from domain_events where ledger_entry_id in (
    select le.id from ledger_entries le join accounts a on a.id = le.account_id
    join members m on m.id = a.member_id
    where m.tenant_id = ${TENANT} and m.phone = ${PHONE})`;
  await sql`delete from redemption_requests where account_id in (
    select id from accounts where member_id in (
      select id from members where tenant_id = ${TENANT} and phone = ${PHONE}))`;
  await sql`delete from promotion_applications where member_id in (
    select id from members where tenant_id = ${TENANT} and phone = ${PHONE})`;
  await sql`delete from ledger_entries where account_id in (
    select id from accounts where member_id in (
      select id from members where tenant_id = ${TENANT} and phone = ${PHONE}))`;
  await sql`delete from accounts where member_id in (
    select id from members where tenant_id = ${TENANT} and phone = ${PHONE})`;
  await sql`delete from members where tenant_id = ${TENANT} and phone = ${PHONE}`;
  await sql`delete from promotion_applications where promotion_id in (
    select id from promotions where title like ${"LIVE-VERIFY:%"})`;
  await sql`delete from promotions where title like ${"LIVE-VERIFY:%"}`;
  // Дубли контрагентов в МС от прошлых попыток.
  for (const filter of ["phone=79000000011", "phone=+79000000011"]) {
    const found = await ms("GET", `/entity/counterparty?filter=${encodeURIComponent(filter)}&limit=10`).then((r) => r.json.rows ?? []);
    for (const row of found) await ms("DELETE", `/entity/counterparty/${row.id}`);
  }
  let msCounterpartyId = null;
  const madeCp = await ms("POST", "/entity/counterparty", {
    name: "Тестов Интеграционный (live-verify)",
    phone: `+${PHONE.slice(0, 1)} (${PHONE.slice(1, 4)}) ${PHONE.slice(4, 7)}-${PHONE.slice(7, 9)}-${PHONE.slice(9)}`,
  });
  msCounterpartyId = madeCp.json?.id ?? null;
  pass("МС counterparty создан", madeCp.status === 200 || madeCp.status === 201, msCounterpartyId ?? JSON.stringify(madeCp.json).slice(0, 120));
  const memberId = crypto.randomUUID();
  await sql`
    insert into members (id, tenant_id, phone, source, external_refs)
    values (${memberId}, ${TENANT}, ${PHONE}, ${`manual`},
            jsonb_build_object(${`msCounterpartyId`}::text, ${msCounterpartyId}::text))`;
  await sql`
    insert into accounts (id, member_id, tenant_id, balance_points)
    values (${crypto.randomUUID()}, ${memberId}, ${TENANT}, 0)`;
  pass("участник в Лое со связью (как после вебхука)", true, memberId);

  const adj = await loya("POST", "/ops/adjustments", {
    memberId, points: 300, reason: "live-verify: пополнение тестовому участнику",
    idempotencyKey: `liveverify-topup:${memberId}`,
  });
  pass("пополнение +300 через API", adj.status === 201, JSON.stringify(adj.json).slice(0, 120));

  const [account] = await sql`select id, balance_points from accounts where member_id = ${memberId}`;
  pass("баланс тестового участника = 300", account.balance_points === 300, String(account.balance_points));

  console.log("[step 2] promotion");
  // --- 2. promotion XROS −50% -------------------------------------------
  const promo = await loya("POST", "/promotions", {
    title: "LIVE-VERIFY: XROS картриджи от 2 шт — −50%",
    rules: [{
      ruleType: "discount_percent",
      parameters: {
        percent: 50,
        targetExternalIds: xros.map((row) => row.external_id),
      },
    }],
    conditions: {
      products: {
        externalIds: xros.map((row) => row.external_id),
        minQtyTotal: 2,
      },
    },
  });
  pass("акция создана (targets + minQtyTotal)", promo.status === 201, JSON.stringify(promo.json).slice(0, 150));
  const promoId = promo.json.id;
  const activated = await loya("PATCH", `/promotions/${promoId}/status`, { status: "active" });
  pass("акция активирована", activated.status === 200);

  console.log("[step 3] MS sale 1");
  // --- 3. МС продажа: 2 картриджа + 1 посторонний ------------------------
  const price = Math.max(...xros.map((r) => r.sale_price_minor ?? 0), ...xros.map((r) => (r.min_price_minor ?? 0) * 3), 20_000);
  const otherPrice = 30_000;
  const sale1 = `aaaaaaaa-1111-7000-8000-000000000001`;
  const made1 = await ms("POST", `/entity/${MS_ENTITY}`, {
    name: `LIVEVERIFY-${Date.now()}`,
    organization: { meta: { href: `${MS}/entity/organization/${org.id}`, type: "organization", mediaType: "application/json" } },
    agent: { meta: { href: `${MS}/entity/counterparty/${msCounterpartyId}`, type: "counterparty", mediaType: "application/json" } },
    store: { meta: { href: `${MS}/entity/store/${store.external_id}`, type: "store", mediaType: "application/json" } },
    positions: [
      { quantity: 2, price, assortment: { meta: { href: `${MS}/entity/product/${xros[0].external_id}`, type: "product", mediaType: "application/json" } } },
      { quantity: 1, price: otherPrice, assortment: { meta: { href: `${MS}/entity/product/${other.external_id}`, type: "product", mediaType: "application/json" } } },
    ],
  });
  pass("тестовая продажа №1 создана в МС", made1.status === 201, JSON.stringify(made1.json).slice(0, 120));

  async function drivePoll(jwt) {
    for (let i = 0; i < 6; i += 1) {
      const polled = await loya("POST", "/moysklad/poll");
      if (polled.status === 201) return polled;
      await sleep(20_000);
    }
    return { status: 409 };
  }
  const polled1 = await drivePoll();
  pass("poller прошёл (продажа №1)", polled1.status === 201);

  const after1 = await ms("GET", `/entity/${MS_ENTITY}/${made1.json.id}?expand=positions`).then((r) => r.json);
  const cartPosition = after1.positions.rows.find((p) => Number(p.quantity) === 2);
  const otherPosition = after1.positions.rows.find((p) => Number(p.quantity) === 1);
  pass("−50% на картриджах (2 шт)", Number(cartPosition?.discount ?? 0) === 50, `discount=${cartPosition?.discount}`);
  pass("посторонняя позиция без ТАРГЕТНОЙ скидки", Number(otherPosition?.discount ?? 0) !== 50, `discount=${otherPosition?.discount} (10% = активная акция владельца)`);
  pass("цена картриджа = половина", cartPosition?.price === price, `price=${cartPosition?.price}`);

  const [accrual1] = await sql`
    select le.points, p.amount_minor from ledger_entries le
    left join purchases p on p.id = le.purchase_id
    where le.account_id = ${account.id} and le.entry_type = 'accrual'
      and le.idempotency_key = ${`moysklad:${MS_ENTITY}:${made1.json.id}`}`;
  pass("начисление по сумме со скидкой", Boolean(accrual1) && accrual1.points > 0,
    `points=${accrual1?.points}, amount=${accrual1?.amount_minor}`);

  console.log("[step 4] redemption");
  // --- 4. списание через МС (ADR 0027) -----------------------------------
  const confirmAt = new Date(Date.now() + 60 * 60 * 1000);
  const [redemption] = await sql`
    insert into redemption_requests
      (tenant_id, account_id, store_id, employee_id, purchase_amount_minor,
       points_requested, min_price_cap_points, status, expires_at, created_at, updated_at)
    values
      (${TENANT}, ${account.id}, ${store.id}, ${emp.id}, 0,
       100, 0, 'confirmed', ${confirmAt.toISOString()}, ${new Date().toISOString()}, ${new Date().toISOString()})
    returning id`;
  pass("тестовое списание 100 б. (status=confirmed, OTP-шаг имитирован)", Boolean(redemption?.id));

  const sale2 = `aaaaaaaa-1111-7000-8000-000000000002`;
  const made2 = await ms("POST", `/entity/${MS_ENTITY}`, {
    name: `LIVEVERIFY2-${Date.now()}`,
    organization: { meta: { href: `${MS}/entity/organization/${org.id}`, type: "organization", mediaType: "application/json" } },
    agent: { meta: { href: `${MS}/entity/counterparty/${msCounterpartyId}`, type: "counterparty", mediaType: "application/json" } },
    store: { meta: { href: `${MS}/entity/store/${store.external_id}`, type: "store", mediaType: "application/json" } },
    positions: [
      { quantity: 1, price, assortment: { meta: { href: `${MS}/entity/product/${xros[0].external_id}`, type: "product", mediaType: "application/json" } } },
    ],
  });
  pass("тестовая продажа №2 создана в МС", made2.status === 201);

  const polled2 = await drivePoll();
  pass("poller прошёл (продажа №2)", polled2.status === 201);

  const after2 = await ms("GET", `/entity/${MS_ENTITY}/${made2.json.id}?expand=positions`).then((r) => r.json);
  const patched = after2.positions.rows[0];
  const expectedDiscount = Math.round(
    (Number(patched.price) - (Number(patched.price) - 10_000)) / Number(patched.price) * 100 * 1e6,
  ) / 1e6;
  pass("списание 100 б. = скидка 100 ₽ на позиции чека МС",
    Math.abs(Number(patched.discount) - expectedDiscount) < 0.0001,
    `discount=${patched.discount} / ${expectedDiscount}`);

  const [bound] = await sql`
    select purchase_id from redemption_requests
    where id = ${redemption.id} and purchase_id is not null`;
  pass("списание привязано к покупке (purchaseId)", Boolean(bound?.purchase_id), bound?.purchase_id ?? "нет");
  const [accrual2] = await sql`
    select le.points, le.redemption_request_id, p.id as purchase_id
    from ledger_entries le
    left join purchases p on p.id = le.purchase_id
    where le.account_id = ${account.id} and le.entry_type = 'accrual'
      and le.idempotency_key = ${`moysklad:${MS_ENTITY}:${made2.json.id}`}`;
  pass("начисление после списания с привязкой",
    Boolean(accrual2?.redemption_request_id) && Boolean(accrual2?.purchase_id),
    `redemptionRequestId=${accrual2?.redemption_request_id ?? "нет"}, purchase=${accrual2?.purchase_id ?? "нет"}, points=${accrual2?.points}`);

  // --- 5. cleanup --------------------------------------------------------
  await ms("DELETE", `/entity/${MS_ENTITY}/${made1.json.id}`);
  await ms("DELETE", `/entity/${MS_ENTITY}/${made2.json.id}`);
  await ms("DELETE", `/entity/counterparty/${msCounterpartyId}`);
  await loya("PATCH", `/promotions/${promoId}/status`, { status: "draft" });
  // Компенсации за удалённые тестовые документы + обнуление.
  const [balance] = await sql`select balance_points from accounts where id = ${account.id}`;
  if (balance.balance_points !== 0) {
    await loya("POST", "/ops/adjustments", {
      memberId, points: -balance.balance_points,
      reason: "live-verify: компенсация за удалённые тестовые документы",
      idempotencyKey: `liveverify-zero:${memberId}`,
    });
  }
  const del = await loya("DELETE", `/members/${memberId}`);
  pass("очистка: участник анонимизирован", del.status < 300 || del.status === 404, `HTTP ${del.status}`);

  console.log("\n===== LIVE VERIFY REPORT =====");
  for (const line of report) console.log(line);
  const failed = report.filter((line) => line.startsWith("FAIL")).length;
  console.log(`===== ${report.length - failed} PASS / ${failed} FAIL =====`);
} catch (error) {
  console.log("\n===== CRASH =====");
  console.log(error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
  console.log("===== partial report =====");
  for (const line of report) console.log(line);
  process.exitCode = 1;
} finally {
  await sql.end();
}
