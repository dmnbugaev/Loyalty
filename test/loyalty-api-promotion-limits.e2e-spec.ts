import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { StoresService } from "../src/stores/stores.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { bootApp, truncateAll } from "./helpers.js";

const API_KEY = "loyaltyapi-test-key";
const PASSWORD = "SuperSecret1!";
const STORE_MS_ID = "44444444-4444-7000-8000-444444444444";
const CP_MS_ID = "55555555-5555-7000-8000-555555555555";
const PRODUCT_MS_ID = "66666666-6666-7000-8000-666666666666";
const RECEIPT_MS_ID = "77777777-7777-7000-8000-777777777777";

const retailStoreMeta = {
  meta: {
    href: `https://api.moysklad.ru/api/remap/1.2/entity/retailstore/${STORE_MS_ID}`,
    id: STORE_MS_ID,
    type: "retailstore",
    mediaType: "application/json",
  },
};

const agentMeta = {
  meta: {
    href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${CP_MS_ID}`,
    id: CP_MS_ID,
    type: "counterparty",
    mediaType: "application/json",
  },
};

const positions = [
  {
    assortment: {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/product/${PRODUCT_MS_ID}`,
        id: PRODUCT_MS_ID,
        type: "product",
        mediaType: "application/json",
      },
    },
    quantity: 1,
    price: 1000,
  },
];

/**
 * A limited discount promotion served through the MoySklad POS (LoyaltyAPI):
 * recalc applies it, the sale finalize must book the application against the
 * receipt key, and the next recalc the same day must reject it (per-member
 * limit reached). Without the bookkeeping the limit never fills — the bug
 * found while auditing the 17-19.12 cash-register complaints.
 */
describe("Loyalty API discount promotion limits (e2e)", () => {
  let app: INestApplication<App>;

  const withToken = (req: request.Test): request.Test =>
    req.set("Lognex-Discount-API-Auth-Token", API_KEY);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async () => ({ ok: false, status: 404, text: async () => "blocked" }))
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.LOYALTY_API_KEY_PROHOOK;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    process.env.LOYALTY_API_KEY_PROHOOK = API_KEY;

    const tenants = app.get(TenantsService);
    const tenant = await tenants.create({ slug: "prohook", name: "ПроХук" });
    await app.get(StoresService).create(
      {
        name: "Алексеевская 7Б",
        address: "Саратов",
        city: "Саратов",
        externalId: STORE_MS_ID,
      },
      tenant.id,
    );
    const employees = app.get(EmployeesService);
    await employees.create({
      login: "p-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: tenant.id,
    });
    const loginResponse = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "p-admin", password: PASSWORD });
    if (loginResponse.status !== 200) {
      throw new Error(`login p-admin: ${loginResponse.status} ${JSON.stringify(loginResponse.body)}`);
    }
    const token = loginResponse.body.accessToken as string;
    const auth = { Authorization: `Bearer ${token}` };

    // Base accrual 0%: recalc previews the earn with the same math the
    // finalize accrual runs, so a rule must exist for either.
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set(auth)
      .send({ name: "Base 0%", ruleType: "accrual_percent", parameters: { percent: 0 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set(auth)
      .send({ status: "active" })
      .expect(200);

    // The promotion under test: −10% receipt-wide, once per member per day.
    const promo = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set(auth)
      .send({
        title: "Скидка 10% раз в день",
        // Фикстура чека датирована 2026-12-20: без явного startsAt активация
        // стартовала бы «сейчас» и акция не была бы активна на момент чека.
        startsAt: "2026-12-01T00:00:00Z",
        rules: [{ ruleType: "discount_percent", parameters: { percent: 10 } }],
        limits: { perMember: { count: 1, period: "per_day" } },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promo.body.id}/status`)
      .set(auth)
      .send({ status: "active" })
      .expect(200);

    // The buyer, linked exactly like the POS links one.
    await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send({ ...agentMeta, retailStore: retailStoreMeta, name: "Смирнов Алексей", phone: "+7 927 100-20-30" }))
      .expect(201);
  });

  const recalc = () =>
    withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/retaildemand/recalc")
      .send({
        retailStore: retailStoreMeta,
        agent: agentMeta,
        positions,
        bonusProgram: { transactionType: "EARNING" },
      }));

  const finalize = () =>
    withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/retaildemand")
      .send({
        meta: {
          href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${RECEIPT_MS_ID}`,
          id: RECEIPT_MS_ID,
          type: "retaildemand",
          mediaType: "application/json",
        },
        retailStore: retailStoreMeta,
        agent: agentMeta,
        positions,
        cashSum: 900,
        noCashSum: 0,
        moment: "2026-12-20 12:00:00",
      }));

  it("recalc discounts, finalize books the application, the next recalc rejects", async () => {
    const first = await recalc().expect(200);
    expect(first.body.positions[0].discountPercent).toBe(10);
    expect(first.body.bonusProgram.transactionType).toBe("EARNING");

    await finalize().expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const applications = await client`
        select promotion_id, member_id, receipt_key from promotion_applications`;
      expect(applications).toHaveLength(1);
      expect(applications[0].receipt_key).toBe(`ms:loyaltyapi:${RECEIPT_MS_ID}`);

      const audit = await client`
        select count(*)::int as n from audit_logs where action = 'promotion.discount_applied'`;
      expect(Number(audit[0].n)).toBe(1);

      const purchases = await client`
        select external_ref from purchases where external_ref = ${`ms:loyaltyapi:${RECEIPT_MS_ID}`}`;
      expect(purchases).toHaveLength(1);
    } finally {
      await client.end();
    }

    // Same member, same day: the limit must now reject the promotion.
    const second = await recalc().expect(200);
    expect(second.body.positions[0].discountPercent).toBe(0);
  });

  it("a finalize replay does not double-book the application", async () => {
    await recalc().expect(200);
    await finalize().expect(201);
    await finalize().expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const applications = await client`
        select count(*)::int as n from promotion_applications`;
      expect(Number(applications[0].n)).toBe(1);
    } finally {
      await client.end();
    }
  });
});
