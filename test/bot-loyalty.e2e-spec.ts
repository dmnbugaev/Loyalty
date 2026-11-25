import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

// OTP delivery in this suite goes through the dev console sender — no network.
process.env.DEV_VERIFICATION_CONSOLE = "true";

const PASSWORD = "SuperSecret1!";
const SERVICE_TOKEN = "website-test-token-prohook";
const TG_USER_ID = 888001;
const PHONE = "79005556677";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

describe("Bot integration (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;
  let storeId: string;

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

    const tenantId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    await tenants.create({ slug: "bunker", name: "Бункер" });
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId,
    });
    await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId,
    });
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");

    storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
        .expect(201)
    ).body.id as string;

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "5%", ruleType: "accrual_percent", parameters: { percent: 5 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const member = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: PHONE, firstName: "Мария", lastName: "Иванова" })
      .expect(201);
    memberId = member.body.member.id as string;
  });

  it("wrong or missing service token is 401", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", "wrong-token")
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(401);
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(401);
  });

  it("unbound telegram gets not_bound", async () => {
    const response = await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(200);
    expect(response.body.status).toBe("not_bound");
    expect(response.body.message).toContain("Привязать");
  });

  it("binding from the chat: request → staff approve → bound snapshot", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/integrations/bot/identity-requests")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({
        tenantSlug: "prohook",
        telegramUserId: TG_USER_ID,
        username: "maria",
        phone: "+7 (900) 555-66-77",
      })
      .expect(200);
    expect(created.body.status).toBe("pending");
    expect(created.body.pairingCode).toBeTruthy();

    await request(app.getHttpServer())
      .post(`/v1/identity-requests/${created.body.requestId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ note: "карта в руках" })
      .expect(200)
      .expect({ memberId });

    // A second request for the same person is answered as already_bound.
    const again = await request(app.getHttpServer())
      .post("/v1/integrations/bot/identity-requests")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, phone: PHONE })
      .expect(200);
    expect(again.body.status).toBe("already_bound");

    const snapshot = await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(200);
    expect(snapshot.body.status).toBe("bound");
    expect(snapshot.body.member).toMatchObject({ phone: PHONE, lastName: "Иванова" });
    expect(snapshot.body.account).toMatchObject({ balancePoints: 0, status: "active" });
    expect(snapshot.body.history).toHaveLength(0);
  });

  it("bound member sees balance, history and pending redemption", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/integrations/bot/identity-requests")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, phone: PHONE })
      .expect(200);
    await request(app.getHttpServer())
      .post(`/v1/identity-requests/${created.body.requestId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    // Accrual 1000₽ → 50 points.
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);

    // Pending redemption request (OTP goes to the dev console here).
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, historyLimit: 5 })
      .expect(200);
    expect(response.body.status).toBe("bound");
    expect(response.body.account).toMatchObject({ balancePoints: 50 });
    expect(response.body.history).toHaveLength(1);
    expect(response.body.history[0]).toMatchObject({ entryType: "accrual", points: 50 });
    expect(response.body.pendingRedemption).toMatchObject({
      pointsRequested: 10,
      storeName: "Садовая",
    });
  });

  it("prohook token cannot read bunker members", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "bunker", telegramUserId: TG_USER_ID })
      .expect(401); // no bunker token configured in test env
  });

  it("invalid phone in binding request is rejected", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/identity-requests")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, phone: "недоступен" })
      .expect(400);
  });
});
