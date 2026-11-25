import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { DB, type Db } from "../src/database/database.module.js";
import { memberIdentities } from "../src/database/schema.js";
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

describe("Statistics «Статистика» (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let db: Db;
  let prohookId: string;
  let bunkerId: string;
  let adminToken: string;
  let rootToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    db = app.get(DB, { strict: false });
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
      fullName: "ProHook Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    await employees.create({
      login: "root",
      password: PASSWORD,
      fullName: "Root",
      role: "super_admin",
    });
    adminToken = await login(app, "ph-admin");
    rootToken = await login(app, "root");

    const create = (token: string, tenantId: string | undefined, phone: string) =>
      request(app.getHttpServer())
        .post(tenantId ? `/v1/members?tenantId=${tenantId}` : "/v1/members")
        .set("Authorization", `Bearer ${token}`)
        .send({ phone })
        .expect(201);

    // ProHook: 3 members (2 active, 1 blocked), 1 with a Telegram identity.
    const m1 = await create(adminToken, undefined, "79006660001");
    const m2 = await create(adminToken, undefined, "79006660002");
    await create(adminToken, undefined, "79006660003");
    await request(app.getHttpServer())
      .patch(`/v1/members/${m2.body.member.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" })
      .expect(200);
    await db.insert(memberIdentities).values({
      memberId: m1.body.member.id as string,
      provider: "telegram",
      providerUserId: "70001",
      verifiedAt: new Date(),
    });

    // Bunker: 1 member.
    await create(rootToken, bunkerId, "79006660011");
  });

  it("tenant admin sees own network totals and sources", async () => {
    const stats = await request(app.getHttpServer())
      .get("/v1/admin/analytics/stats")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    expect(stats.body).toMatchObject({
      membersTotal: 3,
      boundIdentities: 1,
      activeMembers: 2,
      blockedMembers: 1,
    });
    expect(stats.body.bySource).toEqual([{ source: "admin_panel", count: 3 }]);
    expect(stats.body.byTenant).toEqual([]);
  });

  it("super admin sees the per-network breakdown", async () => {
    const stats = await request(app.getHttpServer())
      .get("/v1/admin/analytics/stats")
      .set("Authorization", `Bearer ${rootToken}`)
      .expect(200);

    expect(stats.body.membersTotal).toBe(4);
    const names = (stats.body.byTenant as { tenantName: string; total: number }[]).map(
      (row) => row.tenantName,
    );
    expect(names).toEqual(expect.arrayContaining(["ProHook", "Бункер"]));
    const prohook = (stats.body.byTenant as { tenantName: string; total: number }[]).find(
      (row) => row.tenantName === "ProHook",
    );
    expect(prohook?.total).toBe(3);
  });

  it("manager is allowed, cashier is not", async () => {
    await employees.create({
      login: "ph-manager",
      password: PASSWORD,
      fullName: "ProHook Manager",
      role: "manager",
      tenantId: prohookId,
    });
    const managerToken = await login(app, "ph-manager");
    await request(app.getHttpServer())
      .get("/v1/admin/analytics/stats")
      .set("Authorization", `Bearer ${managerToken}`)
      .expect(200);

    await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "ProHook Cashier",
      role: "cashier",
      tenantId: prohookId,
    });
    const cashierToken = await login(app, "ph-cashier");
    await request(app.getHttpServer())
      .get("/v1/admin/analytics/stats")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(403);
  });
});
