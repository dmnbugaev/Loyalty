import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) {
    throw new Error(`login as ${loginName} failed: ${response.status}`);
  }
  return response.body.accessToken as string;
}

describe("Sales analytics «Продажи» (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let tenantId: string;
  let bunkerId: string;
  let adminToken: string;
  let cashierToken: string;
  let storeA: string;
  let storeB: string;
  let memberIdA: string;
  let memberIdB: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();

    tenantId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;

    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "ProHook Admin",
      role: "tenant_admin",
      tenantId,
    });
    await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "ProHook Cashier",
      role: "cashier",
      tenantId,
    });
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");

    storeA = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    storeB = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Энтузиастов", address: "ул. Энтузиастов, 26", city: "Саратов" })
        .expect(201)
    ).body.id as string;

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Base 5%", ruleType: "accrual_percent", parameters: { percent: 5 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    memberIdA = (
      await request(app.getHttpServer())
        .post("/v1/members")
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({ phone: "79005550001", firstName: "Аня" })
        .expect(201)
    ).body.member.id as string;
    memberIdB = (
      await request(app.getHttpServer())
        .post("/v1/members")
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({ phone: "79005550002", firstName: "Борис" })
        .expect(201)
    ).body.member.id as string;

    const now = Date.now();
    const sale = (memberId: string, storeId: string, amountMinor: number, ref: string, hoursAgo: number) =>
      request(app.getHttpServer())
        .post("/v1/ops/accruals")
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({
          memberId,
          storeId,
          amountMinor,
          externalRef: ref,
          purchasedAt: new Date(now - hoursAgo * 3600 * 1000).toISOString(),
        })
        .expect(201);

    // Two days of sales: 1000 ₽ + 500 ₽ on day-1 (store A, both members),
    // 2000 ₽ on day-0 (store B, member A). One 300 ₽ refund of the last sale.
    await sale(memberIdA, storeA, 100_000, "ПРД-1", 30);
    await sale(memberIdB, storeA, 50_000, "ПРД-2", 30);
    await sale(memberIdA, storeB, 200_000, "ПРД-3", 5);

    const purchases = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberIdA}/purchases`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const lastPurchase = purchases.body.items.find(
      (item: { externalRef: string }) => item.externalRef === "ПРД-3",
    );
    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${lastPurchase.id}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ amountMinor: 30_000, reason: "брак товара возврат по чеку" })
      .expect(201);
  });

  it("computes revenue, avg check, buyers, points and sales vs returns", async () => {
    const from = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    const to = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    const report = await request(app.getHttpServer())
      .get(`/v1/admin/analytics/sales?from=${from}&to=${to}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    expect(report.body).toMatchObject({
      salesCount: 3,
      returnsCount: 1,
      clientsCount: 2,
      accrualPoints: 175, // 5+2+10 minus reversed 1 for the refund share? accrual net of reversal
    });
    // Revenue: 3500 ₽ gross − 300 ₽ refunded = 3200 ₽.
    expect(report.body.revenueNetMinor).toBe(320_000);
    expect(report.body.refundedMinor).toBe(30_000);
    expect(report.body.avgCheckMinor).toBe(Math.round(320_000 / 3));
    expect(report.body.series.length).toBeGreaterThanOrEqual(3);
    // Day buckets sum to the gross revenue.
    const seriesSum = (report.body.series as { revenueMinor: number }[]).reduce(
      (acc, point) => acc + point.revenueMinor,
      0,
    );
    expect(seriesSum).toBe(350_000);
  });

  it("filters by store and rejects bad groupBy", async () => {
    const from = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
    const to = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    const storeOnly = await request(app.getHttpServer())
      .get(`/v1/admin/analytics/sales?from=${from}&to=${to}&storeId=${storeA}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(storeOnly.body.salesCount).toBe(2);
    expect(storeOnly.body.revenueNetMinor).toBe(150_000);

    await request(app.getHttpServer())
      .get(`/v1/admin/analytics/sales?groupBy=hour`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(400);
  });

  it("tenant isolation: bunker admin sees nothing from prohook", async () => {
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerToken = await login(app, "bn-admin");
    const report = await request(app.getHttpServer())
      .get(`/v1/admin/analytics/sales`)
      .set("Authorization", `Bearer ${bunkerToken}`)
      .expect(200);
    expect(report.body.salesCount).toBe(0);
    expect(report.body.revenueNetMinor).toBe(0);
  });
});
