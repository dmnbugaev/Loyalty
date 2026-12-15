import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

async function login(app: INestApplication<App>, login: string, password = PASSWORD): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login, password });
  if (response.status !== 200) {
    throw new Error(`login as ${login} failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body.accessToken as string;
}

describe("Tenants, stores, employees admin API (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let superToken: string;
  let prohookTenantId: string;
  let bunkerTenantId: string;
  let prohookAdminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    await employees.create({
      login: "root",
      password: PASSWORD,
      fullName: "Root",
      role: "super_admin",
    });
    superToken = await login(app, "root");

    prohookTenantId = (
      await request(app.getHttpServer())
        .post("/v1/tenants")
        .set("Authorization", `Bearer ${superToken}`)
        .send({ slug: "prohook", name: "ProHook" })
        .expect(201)
    ).body.id as string;
    bunkerTenantId = (
      await request(app.getHttpServer())
        .post("/v1/tenants")
        .set("Authorization", `Bearer ${superToken}`)
        .send({ slug: "bunker", name: "Бункер" })
        .expect(201)
    ).body.id as string;

    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "ProHook Admin",
      role: "tenant_admin",
      tenantId: prohookTenantId,
    });
    prohookAdminToken = await login(app, "ph-admin");
  });

  it("cashier cannot create tenants or stores", async () => {
    await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId: prohookTenantId,
    });
    const token = await login(app, "ph-cashier");
    await request(app.getHttpServer())
      .post("/v1/tenants")
      .set("Authorization", `Bearer ${token}`)
      .send({ slug: "x", name: "X" })
      .expect(403);
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "S", address: "Street 1", city: "Saratov" })
      .expect(403);
  });

  it("tenant admin creates a store in own network; foreign network is invisible", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
      .expect(201);
    expect(created.body.tenantId).toBe(prohookTenantId);

    // Another tenant's store is 404, and cannot be updated.
    await request(app.getHttpServer())
      .get(`/v1/stores/${created.body.id}`)
      .set(
        "Authorization",
        `Bearer ${await loginAsBunkerAdmin()}`,
      )
      .expect(404);
    await request(app.getHttpServer())
      .patch(`/v1/stores/${created.body.id}`)
      .set("Authorization", `Bearer ${await loginAsBunkerAdmin()}`)
      .send({ name: "Hacked" })
      .expect(404);
  });

  async function loginAsBunkerAdmin(): Promise<string> {
    const existing = await employees.findByLogin("bn-admin");
    if (!existing) {
      await employees.create({
        login: "bn-admin",
        password: PASSWORD,
        fullName: "Bunker Admin",
        role: "tenant_admin",
        tenantId: bunkerTenantId,
      });
    }
    return login(app, "bn-admin");
  }

  it("store list is scoped to the employee network", async () => {
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${await loginAsBunkerAdmin()}`)
      .send({ name: "Энгельса", address: "пр. Энгельса, 4", city: "Энгельс" })
      .expect(201);

    const prohookList = await request(app.getHttpServer())
      .get("/v1/stores")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .expect(200);
    expect(prohookList.body).toHaveLength(1);
    expect(prohookList.body[0].city).toBe("Саратов");

    const all = await request(app.getHttpServer())
      .get("/v1/stores")
      .set("Authorization", `Bearer ${superToken}`)
      .expect(200);
    expect(all.body).toHaveLength(2);
  });

  it("suspended tenant blocks its employees' logins", async () => {
    await request(app.getHttpServer())
      .patch(`/v1/tenants/${prohookTenantId}`)
      .set("Authorization", `Bearer ${superToken}`)
      .send({ status: "suspended" })
      .expect(200);
    await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "ph-admin", password: PASSWORD })
      .expect(403);
  });

  it("tenant admin cannot create super admins or a second active tenant admin; super admin can", async () => {
    // Privilege escalation to platform admin is forbidden.
    await request(app.getHttpServer())
      .post("/v1/employees")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ login: "evil-root", password: PASSWORD, fullName: "Evil Root", role: "super_admin" })
      .expect(403);

    // ph-admin already holds the single active tenant_admin slot in ProHook.
    await request(app.getHttpServer())
      .post("/v1/employees")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ login: "evil", password: PASSWORD, fullName: "Evil Admin", role: "tenant_admin" })
      .expect(409);

    const cashier = await request(app.getHttpServer())
      .post("/v1/employees")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ login: "ph-cashier2", password: PASSWORD, fullName: "Cashier Two", role: "cashier" })
      .expect(201);
    expect(cashier.body.tenantId).toBe(prohookTenantId);

    await request(app.getHttpServer())
      .post("/v1/employees")
      .set("Authorization", `Bearer ${superToken}`)
      .send({
        login: "bn-admin2",
        password: PASSWORD,
        fullName: "Bunker Admin Two",
        role: "tenant_admin",
        tenantId: bunkerTenantId,
      })
      .expect(201);
  });

  it("employee list excludes password hashes and is tenant-scoped", async () => {
    const list = await request(app.getHttpServer())
      .get("/v1/employees")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .expect(200);
    // root (super) and bn-admin must not leak; ph-admin visible
    const logins = list.body.map((e: { login: string }) => e.login);
    expect(logins).toContain("ph-admin");
    expect(logins).not.toContain("root");
    for (const row of list.body) {
      expect(row.passwordHash).toBeUndefined();
    }
  });

  it("disabling an employee revokes their token", async () => {
    const target = await employees.findByLogin("ph-admin");
    await request(app.getHttpServer())
      .patch(`/v1/employees/${target!.id}/status`)
      .set("Authorization", `Bearer ${superToken}`)
      .send({ status: "disabled" })
      .expect(200);
    await request(app.getHttpServer())
      .get("/v1/stores")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .expect(401);
  });

  it("admin mutations are audited", async () => {
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${prohookAdminToken}`)
      .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
      .expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`select action, actor_type from audit_logs order by created_at`) as {
      action: string;
      actor_type: string;
    }[];
    await client.end();
    const actions = rows.map((r) => r.action);
    expect(actions).toContain("tenant.created");
    expect(actions).toContain("store.created");
    expect(rows.every((r) => r.actor_type === "employee")).toBe(true);
  });
});
