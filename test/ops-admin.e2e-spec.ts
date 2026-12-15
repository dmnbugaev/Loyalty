import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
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

describe("Reconciliation and audit logs (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let tenantId: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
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
    adminToken = await login(app, "ph-admin");
    // Generate audit rows.
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
      .expect(201);
  });

  it("reconciliation is clean when the invariant holds", async () => {
    const report = await request(app.getHttpServer())
      .get("/v1/admin/reconciliation")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(report.body.mismatchCount).toBe(0);
    expect(report.body.accountsChecked).toBe(0); // no members yet
  });

  it("reconciliation detects a tampered balance", async () => {
    const member = await members.create({ phone: "79001112233" }, tenantId, "import_teyca");
    const accountId = member.account.id;

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update accounts set balance_points = 999 where id = ${accountId}`;
    await client.end();

    const report = await request(app.getHttpServer())
      .get("/v1/admin/reconciliation")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(report.body.mismatchCount).toBe(1);
    expect(report.body.mismatches[0]).toMatchObject({
      accountId,
      balancePoints: 999,
      ledgerSum: 0,
    });
  });

  it("audit log lists admin actions for the own tenant only", async () => {
    const otherTenant = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: otherTenant,
    });
    const bunkerToken = await login(app, "bn-admin");
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${bunkerToken}`)
      .send({ name: "Энгельса", address: "пр. Энгельса, 4", city: "Энгельс" })
      .expect(201);

    const mine = await request(app.getHttpServer())
      .get("/v1/audit-logs")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(mine.body.total).toBeGreaterThanOrEqual(1);
    expect(mine.body.items.every((row: { tenantId: string }) => row.tenantId === tenantId)).toBe(true);

    const filtered = await request(app.getHttpServer())
      .get("/v1/audit-logs?action=store.created")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(filtered.body.items.every((row: { action: string }) => row.action === "store.created")).toBe(true);
  });
});
