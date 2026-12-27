import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { LedgerService } from "../src/ledger/ledger.service.js";
import { MembersService } from "../src/members/members.service.js";
import { LoyaltyApiService } from "../src/loyalty-api/loyalty-api.service.js";
import { StoresService } from "../src/stores/stores.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { MS_FETCH } from "../src/loyalty-api/loyalty-api.fetch.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const API_KEY = "loyaltyapi-money-key";
const STORE_MS_ID = "22222222-2222-7000-8000-222222222222";
const CP_ID = "11111111-1111-7000-8000-111111111111";
const PRODUCT_MS_ID = "cccccccc-1111-7000-8000-111111111111";

/** MoySklad retailstore lookups the stub served — the resolveStore trail. */
let retailstoreLookups = 0;

/**
 * Receipt money flow over the Loyalty API: recalc → sale → return, with the
 * OTP kill switch on (delivery itself is covered by the verification specs;
 * the e2e network is blocked).
 */
describe("Loyalty API 1.0 receipt money (e2e)", () => {
  let app: INestApplication<App>;
  let tenants: TenantsService;
  let employees: EmployeesService;
  let ledger: LedgerService;
  let members: MembersService;

  const withToken = (req: request.Test): request.Test =>
    req.set("Lognex-Discount-API-Auth-Token", API_KEY);

  const posAgent = (): Record<string, unknown> => ({
    retailStore: { meta: { href: "x", id: STORE_MS_ID, type: "retailstore" }, name: "Алексеевская 7Б" },
    meta: { href: "x", id: CP_ID, type: "counterparty" },
    name: "Смирнов Алексей Петрович",
    phone: "+7 927 100-20-30",
  });

  let tenantId = "";
  let memberId = "";

  beforeAll(async () => {
    process.env.OTP_CONFIRMATION_DISABLED = "true";
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async () => ({ ok: false, status: 404, text: async () => "blocked" }))
      .overrideProvider(MS_FETCH)
      .useValue(async (url: string) => {
        // The retailstore lookup maps the POS point to its warehouse row.
        if (/\/entity\/retailstore\//.test(url)) {
          retailstoreLookups += 1;
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${STORE_MS_ID}` } } }),
          };
        }
        return { ok: false, status: 404, text: async () => "blocked" };
      })
      .compile();
    app = await bootApp(moduleRef);
    tenants = app.get(TenantsService);
    employees = app.get(EmployeesService);
    ledger = app.get(LedgerService);
    members = app.get(MembersService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.LOYALTY_API_KEY_PROHOOK;
    delete process.env.MOYSKLAD_TOKEN_PROHOOK;
    delete process.env.OTP_CONFIRMATION_DISABLED;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    retailstoreLookups = 0;
    process.env.LOYALTY_API_KEY_PROHOOK = API_KEY;
    process.env.MOYSKLAD_TOKEN_PROHOOK = "ms-token";

    const tenant = await tenants.create({ slug: "prohook", name: "ПроХук" });
    tenantId = tenant.id;
    await app.get(StoresService).create(
      { name: "Алексеевская 7Б", address: "Саратов", city: "Саратов", externalId: STORE_MS_ID },
      tenantId,
    );
    const employee = await employees.create({
      login: "p-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId,
    });
    const token = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "p-admin", password: PASSWORD })
      .then((r) => r.body.accessToken as string);
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Base 5%", ruleType: "accrual_percent", parameters: { percent: 5 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${token}`)
      .send({ status: "active" })
      .expect(200);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      await client`
        insert into moysklad_products
          (tenant_id, external_id, name, data_hash, min_price_minor, sale_price_minor)
        values (${tenantId}, ${PRODUCT_MS_ID}, 'Pod DE5000', 'hash', 50000, 100000)`;
    } finally {
      await client.end();
    }
    // A store-scoped 30% promotion on the aromatizer SKU — the recalc layer
    // must fold it into the POS positions (ADR 0016 semantics, POS-era).
    const client2 = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const [promo] = await client2`
        insert into promotions (tenant_id, title, status, combination_mode)
        values (${tenantId}, 'Тест уценки ароматизаторов −30%', 'active', 'all') returning id`;
      await client2`
        insert into promotion_rules (promotion_id, rule_type, parameters)
        values (${promo.id}, 'discount_percent', ${JSON.stringify({
          percent: 30,
          targetExternalIds: [PRODUCT_MS_ID],
        })}::jsonb)`;
      const [store] = await client2`
        select id from stores where tenant_id = ${tenantId} and external_id = ${STORE_MS_ID}`;
      await client2`
        insert into promotion_stores (promotion_id, store_id) values (${promo.id}, ${store.id})`;
    } finally {
      await client2.end();
    }

    const created = await withToken(
      request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/counterparty"),
    )
      .send(posAgent())
      .expect(201);
    memberId = created.body.id;

    const card = await members.findById(memberId);
    await ledger.adjust({
      tenantId,
      accountId: card.account.id,
      employeeId: employee.id,
      points: 1000,
      reason: "e2e seed",
      idempotencyKey: `seed:${memberId}`,
    });
  });

  const balance = async (): Promise<number> => {
    const card = await members.findById(memberId);
    return card.account.balancePoints;
  };

  const recalc = (overrides: Record<string, unknown> = {}) =>
    withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand/recalc"))
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID, type: "retailstore" }, name: "Алексеевская 7Б" },
        agent: {
          meta: { href: "x", id: CP_ID, type: "counterparty" },
          name: "Смирнов Алексей Петрович",
          phone: "+7 927 100-20-30",
        },
        positions: [
          {
            assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
            quantity: 2,
            price: 1000.0,
          },
        ],
        ...overrides,
      })
      .expect(200);

  it("recalc SPENDING returns the max absorbable redemption, split to the min price", async () => {
    const response = await recalc({
      bonusProgram: { transactionType: "SPENDING" },
    });

    // 2 × 1000 ₽ with the −30% promo → 700 ₽ promo price, min price 500 ₽:
    // the basket absorbs 2 × 200 ₽ = 400 points (headroom is measured from
    // the PROMO price now). Balance 1000 is not the limiting side.
    expect(response.body.bonusProgram.transactionType).toBe("SPENDING");
    expect(response.body.bonusProgram.agentBonusBalance).toBe(1000);
    expect(response.body.bonusProgram.bonusValueToSpend).toBe(400);
    // Money part 2000 − 600 (promo) − 400 (points) = 1000 ₽ at 5% — but a
    // redemption receipt earns nothing (ADR 0028): no earn line at all.
    expect(response.body.bonusProgram.bonusValueToEarn).toBe(0);
    expect(response.body.bonusProgram.agentBonusBalanceAfter).toBe(600);
    expect(response.body.bonusProgram.paidByBonusPoints).toBe(400.0);
    expect(response.body.bonusProgram.receiptExtraInfo).toBe("Списано 400 б.");
    // OTP kill switch is on in this spec.
    expect(response.body.needVerification).toBe(false);

    // Both units drop to the minimum price in a single split row.
    expect(response.body.positions).toEqual([
      expect.objectContaining({
        quantity: 2,
        price: 1000.0,
        discountPercent: 50,
        discountedPrice: 500.0,
      }),
    ]);
  });

  it("recalc respects preferredBonusToSpend and stays whole on EARNING", async () => {
    const partial = await recalc({
      bonusProgram: { transactionType: "SPENDING", preferredBonusToSpend: 300 },
    });
    expect(partial.body.bonusProgram.bonusValueToSpend).toBe(300);
    // A redemption receipt earns nothing (ADR 0028): the balance loses
    // exactly the 300 spent points.
    expect(partial.body.bonusProgram.bonusValueToEarn).toBe(0);
    expect(partial.body.bonusProgram.agentBonusBalanceAfter).toBe(700);
    // Per-unit split from the 700 ₽ promo price: 300 ₽ of points → one unit
    // at the 500 ₽ minimum, one at 700 − 100 = 600 ₽.
    expect(partial.body.positions).toHaveLength(2);
    expect(partial.body.positions[0]).toMatchObject({
      quantity: 1,
      discountPercent: 50,
      discountedPrice: 500.0,
    });
    expect(partial.body.positions[1]).toMatchObject({ quantity: 1, discountPercent: 40, discountedPrice: 600.0 });

    const earning = await recalc();
    expect(earning.body.bonusProgram.transactionType).toBe("EARNING");
    expect(earning.body.bonusProgram.bonusValueToSpend).toBe(0);
    // Promo money part 1400 ₽ at 5% → 70 points, balance untouched.
    expect(earning.body.bonusProgram.bonusValueToEarn).toBe(70);
    expect(earning.body.bonusProgram.agentBonusBalanceAfter).toBe(1070);
  });

  it("recalc accepts preferredBonusToSpend at the request root (register behavior)", async () => {
    // The real MoySklad register (Энтузиастов 54, 2026-12-27) sends the
    // cashier's stepper amount at the request ROOT while bonusProgram holds
    // only transactionType — the spec puts the field inside bonusProgram;
    // both placements must work.
    const response = await withToken(
      request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand/recalc"),
    )
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID, type: "retailstore" }, name: "Алексеевская 7Б" },
        agent: {
          meta: { href: "x", id: CP_ID, type: "counterparty" },
          name: "Смирнов Алексей Петрович",
          phone: "+7 927 100-20-30",
        },
        positions: [
          {
            assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
            quantity: 2,
            price: 1000.0,
          },
        ],
        bonusProgram: { transactionType: "SPENDING" },
        preferredBonusToSpend: 200,
      })
      .expect(200);
    expect(response.body.bonusProgram.bonusValueToSpend).toBe(200);
    expect(response.body.bonusProgram.bonusValueToEarn).toBe(0);
    expect(response.body.bonusProgram.agentBonusBalanceAfter).toBe(800);
  });

  it("recalc folds promotion price discounts into positions and the earn base", async () => {
    const response = await recalc({
      bonusProgram: { transactionType: "SPENDING", preferredBonusToSpend: 0 },
    });
    // 2 × 1000 ₽ with −30% on the SKU → 2 × 700 ₽ = 1400 ₽ money part at 5%.
    expect(response.body.bonusProgram.bonusValueToSpend).toBe(0);
    expect(response.body.bonusProgram.bonusValueToEarn).toBe(70);
    expect(response.body.positions).toEqual([
      expect.objectContaining({
        quantity: 2,
        price: 1000.0,
        discountPercent: 30,
        discountedPrice: 700.0,
      }),
    ]);
  });

  it("verify with the OTP kill switch returns a placeholder code", async () => {
    const response = await withToken(
      request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand/verify"),
    )
      .send({ retailStore: { meta: { href: "x", id: STORE_MS_ID } }, counterpartyId: CP_ID })
      .expect(200);
    expect(response.body.verificationCode).toBe("000000");
    expect(response.body.timeForRepeat).toBe(30);
    expect(response.body.messageForCashier).toContain("отключено");
  });

  it("sale burns the redeemed points, earns nothing and replays idempotently", async () => {
    const sale = async (overrides: Record<string, unknown> = {}) =>
      withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand"))
        .send({
          retailStore: { meta: { href: "x", id: STORE_MS_ID } },
          meta: { href: "x", id: "dddddddd-1111-7000-8000-111111111111" },
          agent: posAgent(),
          name: "Чек 1",
          moment: "2026-12-17 12:00:00",
          positions: [
            {
              assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
              quantity: 2,
              price: 1000.0,
              discountPercent: 50,
              discountedPrice: 500.0,
            },
          ],
          bonusProgram: { bonusValueToSpend: 1000, bonusValueToEarn: 0 },
          cashSum: 3000.0,
          noCashSum: 0,
          ...overrides,
        });
    const response = await sale();
    if (response.status !== 201) {
      console.log("SALE RESPONSE", JSON.stringify(response.body), response.status);
    }
    expect(response.status).toBe(201);
    // 1000 − 1000 spent; the money part earns nothing on a redemption
    // receipt (ADR 0028).
    expect(await balance()).toBe(0);

    // The receipt still backs refunds: the purchase is recorded with its
    // money part, the redemption is linked, the monthly spend is counted —
    // only the accrual entry is absent (ADR 0028).
    const purchases = await ledger.purchasesForAccount(memberId, 1, 10);
    expect(purchases.total).toBe(1);
    expect(purchases.items[0].amountMinor).toBe(300_000);
    const card = await members.findById(memberId);
    const entries = await ledger.entriesForAccount(card.account.id, 1, 50);
    expect(entries.items.filter((entry) => entry.entryType === "accrual")).toHaveLength(0);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const stats = (await client`
      select spend_minor, purchases_count from member_period_stats
      where member_id = ${memberId}`) as { spend_minor: number; purchases_count: number }[];
    await client.end();
    expect(Number(stats[0].spend_minor)).toBe(300_000);
    expect(stats[0].purchases_count).toBe(1);

    // Replayed notification: nothing changes (one purchase, one redemption).
    await sale();
    expect(await balance()).toBe(0);
    expect((await ledger.purchasesForAccount(memberId, 1, 10)).total).toBe(1);
  });

  it("sale without redemption still accrues on the money part", async () => {
    await withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand"))
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID } },
        meta: { href: "x", id: "dddddddd-3333-7000-8000-111111111111" },
        agent: posAgent(),
        name: "Чек 3",
        moment: "2026-12-17 15:00:00",
        positions: [
          {
            assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
            quantity: 2,
            price: 1000.0,
            discountPercent: 30,
            discountedPrice: 700.0,
          },
        ],
        bonusProgram: { bonusValueToSpend: 0, bonusValueToEarn: 70 },
        cashSum: 1400.0,
        noCashSum: 0,
      })
      .expect(201);
    // No redemption → the 1400 ₽ money part earns 5% = 70 points as usual.
    expect(await balance()).toBe(1070);
  });

  it("partial redemption burns exactly the POS-entered amount and earns nothing", async () => {
    // The cashier entered 300 of the 400 absorbable / 1000 available
    // (recalc honors preferredBonusToSpend — see the recalc test above).
    await withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand"))
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID } },
        meta: { href: "x", id: "dddddddd-4444-7000-8000-111111111111" },
        agent: posAgent(),
        name: "Чек 4",
        moment: "2026-12-17 16:00:00",
        positions: [
          {
            assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
            quantity: 2,
            price: 1000.0,
            discountPercent: 40,
            discountedPrice: 600.0,
          },
        ],
        bonusProgram: { bonusValueToSpend: 300, bonusValueToEarn: 0 },
        cashSum: 1100.0,
        noCashSum: 0,
      })
      .expect(201);
    // Exactly the entered 300 burned; no accrual on the 1100 ₽ money part.
    expect(await balance()).toBe(700);
    const purchases = await ledger.purchasesForAccount(memberId, 1, 10);
    expect(purchases.total).toBe(1);
    expect(purchases.items[0].amountMinor).toBe(110_000);
  });

  it("return compensates the linked sale", async () => {
    await withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand"))
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID } },
        meta: { href: "x", id: "dddddddd-2222-7000-8000-111111111111" },
        agent: posAgent(),
        name: "Чек 2",
        moment: "2026-12-17 13:00:00",
        positions: [
          {
            assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
            quantity: 2,
            price: 1000.0,
            discountPercent: 50,
            discountedPrice: 500.0,
          },
        ],
        bonusProgram: { bonusValueToSpend: 1000, bonusValueToEarn: 150 },
        cashSum: 3000.0,
        noCashSum: 0,
      })
      .expect(201);
    // 1000 − 1000 spent; a redemption receipt earns nothing (ADR 0028).
    expect(await balance()).toBe(0);

    await withToken(request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retailsalesreturn"))
      .send({
        retailStore: { meta: { href: "x", id: STORE_MS_ID } },
        meta: { href: "x", id: "eeeeeeee-1111-7000-8000-111111111111" },
        demand: { meta: { href: "x", id: "dddddddd-2222-7000-8000-111111111111" } },
        agent: posAgent(),
        name: "Возврат 1",
        moment: "2026-12-17 14:00:00",
        cashSum: 3000.0,
        noCashSum: 0,
      })
      .expect(201);
    // Redemption returned, nothing to reverse — the member is whole again.
    expect(await balance()).toBe(1000);
  });

  it("POS retailstore uuid resolves to the warehouse store", async () => {
    const POS_RETAILSTORE = "99999999-9999-7000-8000-999999999999";
    const call = () =>
      withToken(
        request(app.getHttpServer()).post("/v1/ms-loyalty/prohook/retaildemand/recalc"),
      )
        .send({
          retailStore: { meta: { href: "x", id: POS_RETAILSTORE, type: "retailstore" } },
          agent: {
            meta: { href: "x", id: CP_ID, type: "counterparty" },
            phone: "+7 927 100-20-30",
          },
          positions: [
            {
              assortment: { meta: { href: "x", id: PRODUCT_MS_ID, idType: "native", type: "product" } },
              quantity: 1,
              price: 1000.0,
            },
          ],
          bonusProgram: { transactionType: "SPENDING", preferredBonusToSpend: 0 },
        })
        .expect(200);
    const response = await call();
    // Same SKU → same promo math as the warehouse-id calls.
    expect(response.body.positions[0].discountedPrice).toBe(700.0);
    expect(retailstoreLookups).toBe(1);

    // Simulate a process restart (the in-process cache is gone): the next
    // resolve must come from the persisted DB map and NOT from MoySklad —
    // its API can be blocked (2026-12-27, error 1061) while registers keep
    // working.
    const api = app.get(LoyaltyApiService);
    (api as unknown as { retailStoreCache: Map<string, unknown> }).retailStoreCache.clear();
    const replay = await call();
    expect(replay.body.positions[0].discountedPrice).toBe(700.0);
    expect(retailstoreLookups).toBe(1);
  });

  it("giftcard search is a spec-shaped 404", async () => {
    const response = await withToken(
      request(app.getHttpServer()).get(
        `/v1/ms-loyalty/prohook/giftcard?name=GC-1&retailStoreId=${STORE_MS_ID}`,
      ),
    ).expect(404);
    expect(response.body.errors[0].code).toBe(999);
  });
});
