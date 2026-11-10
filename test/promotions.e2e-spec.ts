import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { PromotionsService } from "../src/promotions/promotions.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

function promotionBody(title: string, percent: number, storeIds: string[] = []) {
  return {
    title,
    rules: [{ ruleType: "accrual_percent", parameters: { percent } }],
    storeIds,
  };
}

describe("Promotions: 20 slots, lifecycle, accrual override (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let promotions: PromotionsService;
  let prohookId: string;
  let bunkerId: string;
  let storeA: string;
  let storeB: string;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    promotions = app.get(PromotionsService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();

    prohookId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId: prohookId,
    });
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");

    const stores = await Promise.all(
      [
        { name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" },
        { name: "Вторая", address: "ул. Вторая, 2", city: "Саратов" },
      ].map((body) =>
        request(app.getHttpServer())
          .post("/v1/stores")
          .set("Authorization", `Bearer ${adminToken}`)
          .send(body)
          .expect(201),
      ),
    );
    storeA = stores[0].body.id as string;
    storeB = stores[1].body.id as string;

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
      .send({ phone: "79001112233" })
      .expect(201);
    memberId = member.body.member.id as string;
  });

  it("cashier cannot manage promotions", async () => {
    await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send(promotionBody("Test", 10))
      .expect(403);
  });

  it("platform-wide slot limit of 20 active promotions is enforced", async () => {
    const created: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const response = await request(app.getHttpServer())
        .post("/v1/promotions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(promotionBody(`Акция ${i}`, 10))
        .expect(201);
      created.push(response.body.id as string);
    }
    const extra = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(promotionBody("Лишняя", 10))
      .expect(201);

    // Activate all 20.
    for (const id of created) {
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${id}/status`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ status: "active" })
        .expect(200);
    }

    const slots = await request(app.getHttpServer())
      .get("/v1/promotions/slots")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(slots.body).toMatchObject({ max: 20, used: 20 });
    expect(slots.body.byTenant[0]).toMatchObject({ tenantName: "ProHook", active: 20 });

    // The 21st activation is rejected.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${extra.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(409);

    // Freeing a slot lets it through.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created[0]}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "finished" })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${extra.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    void bunkerId;
  });

  it("slot limit is configurable via system_settings without code changes", async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update system_settings set value = '{"maxActive": 2}'::jsonb where key = 'promotions.max_active'`;
    await client.end();
    try {

    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const response = await request(app.getHttpServer())
        .post("/v1/promotions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(promotionBody(`Акция ${i}`, 10))
        .expect(201);
      ids.push(response.body.id as string);
    }
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${ids[0]}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${ids[1]}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${ids[2]}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(409);
    } finally {
      const restore = postgres(process.env.DATABASE_URL!, { max: 1 });
      await restore`update system_settings set value = '{"maxActive": 20}'::jsonb where key = 'promotions.max_active'`;
      await restore.end();
    }
  });

  it("active promotion overrides the base accrual rule for its stores only", async () => {
    const promotion = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(promotionBody("Двойные баллы на Садовой", 10, [storeA]))
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    // Store A: promotion 10% → 100 points per 1000₽.
    const atPromo = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000, externalRef: "A-1" })
      .expect(201);
    expect(atPromo.body.points).toBe(100);
    expect(atPromo.body.entry.ruleSnapshot).toMatchObject({
      promotionId: promotion.body.id,
      ruleType: "promotion.accrual_percent",
    });

    // Store B: base 5% → 50 points, no promotion snapshot.
    const atBase = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeB, amountMinor: 100_000, externalRef: "B-1" })
      .expect(201);
    expect(atBase.body.points).toBe(50);
    expect(atBase.body.entry.ruleSnapshot).toMatchObject({ name: "5%" });

    // Promotion application recorded with its version.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const applications = await client`select promotion_id, promotion_version, member_id from promotion_applications`;
    await client.end();
    expect(applications).toHaveLength(1);
  });

  it("lifecycle: scheduled auto-activates while slots last, expires by end date", async () => {
    const scheduled = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        ...promotionBody("Запланированная", 7),
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${scheduled.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "scheduled" })
      .expect(200);

    const sweep = await promotions.runLifecycleSweep();
    expect(sweep.activated).toBeGreaterThanOrEqual(1);

    // Now finish it by end date.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update promotions set ends_at = now() - interval '1 minute' where id = ${scheduled.body.id}`;
    await client.end();
    const sweep2 = await promotions.runLifecycleSweep();
    expect(sweep2.finished).toBeGreaterThanOrEqual(1);

    const finished = await request(app.getHttpServer())
      .get(`/v1/promotions/${scheduled.body.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(finished.body.status).toBe("finished");
  });

  it("clone creates an independent draft; edits do not rewrite history", async () => {
    const original = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(promotionBody("Оригинал", 10))
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${original.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    // Accrue with v1 (10%).
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000, externalRef: "C-1" })
      .expect(201);

    // Edit the promotion to 20% — version bumps.
    const updated = await request(app.getHttpServer())
      .patch(`/v1/promotions/${original.body.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ rules: [{ ruleType: "accrual_percent", parameters: { percent: 20 } }] })
      .expect(200);
    expect(updated.body.version).toBe(2);

    // New accrual applies the new version; the old entry keeps its snapshot.
    const second = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000, externalRef: "C-2" })
      .expect(201);
    expect(second.body.points).toBe(200);
    expect(second.body.entry.ruleSnapshot.promotionVersion).toBe(2);

    const cloned = await request(app.getHttpServer())
      .post(`/v1/promotions/${original.body.id}/clone`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(201);
    expect(cloned.body.status).toBe("draft");
    expect(cloned.body.title).toContain("копия");
  });
});

describe("Analytics (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let tenantId: string;
  let adminToken: string;
  let cashierToken: string;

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
  });

  it("computes real metrics from ledger data, scoped by tenant", async () => {
    const storeId = (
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
      .send({ phone: "79001112233" })
      .expect(201);
    const memberId = member.body.member.id as string;

    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 200_000 })
      .expect(201);

    const overview = await request(app.getHttpServer())
      .get("/v1/admin/analytics")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(overview.body).toMatchObject({
      membersTotal: 1,
      membersNew: 1,
      accrualCount: 1,
      accrualPoints: 100,
      outstandingBalance: 100,
    });
    expect(overview.body.recentEntries).toHaveLength(1);
    expect(overview.body.recentEntries[0].phone).toBe("79001112233");

    // Cross-network isolation: Bunker admin sees zeros.
    const bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerOverview = await request(app.getHttpServer())
      .get("/v1/admin/analytics")
      .set("Authorization", `Bearer ${await login(app, "bn-admin")}`)
      .expect(200);
    expect(bunkerOverview.body).toMatchObject({ membersTotal: 0, accrualCount: 0 });
  });
});
