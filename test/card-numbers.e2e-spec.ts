import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { ImportService } from "../src/imports/import.service.js";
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

describe("Member card numbers (e2e, ADR 0010)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let imports: ImportService;
  let prohookId: string;
  let bunkerId: string;
  let cashierToken: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    imports = app.get(ImportService);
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
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "ProHook Cashier",
      role: "cashier",
      tenantId: prohookId,
    });
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");
  });

  it("numbers are sequential per tenant and independent across tenants", async () => {
    const first = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79001000001", firstName: "Анна" })
      .expect(201);
    const second = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79001000002", firstName: "Борис" })
      .expect(201);

    expect(first.body.member.cardNumber).toBe(1_000_001);
    expect(second.body.member.cardNumber).toBe(1_000_002);

    // Same person joins Bunker: numbering restarts there.
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerToken = await login(app, "bn-admin");
    const bunkerMember = await request(app.getHttpServer())
      .post(`/v1/members?tenantId=${bunkerId}`)
      .set("Authorization", `Bearer ${bunkerToken}`)
      .send({ phone: "79001000001", firstName: "Анна" })
      .expect(201);
    expect(bunkerMember.body.member.cardNumber).toBe(1_000_001);
  });

  it("search by card number finds the member and respects tenant isolation", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79002000001", firstName: "Вера" })
      .expect(201);
    const cardNumber = created.body.member.cardNumber as number;

    const found = await request(app.getHttpServer())
      .get(`/v1/members/search?card=${cardNumber}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(found.body.total).toBe(1);
    expect(found.body.items[0].phone).toBe("79002000001");

    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerToken = await login(app, "bn-admin");
    const foreign = await request(app.getHttpServer())
      .get(`/v1/members/search?card=${cardNumber}`)
      .set("Authorization", `Bearer ${bunkerToken}`)
      .expect(200);
    expect(foreign.body.total).toBe(0);
  });

  it("accrual resolves the member by card number", async () => {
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
      .send({ name: "Base 5%", ruleType: "accrual_percent", parameters: { percent: 5 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79003000001", firstName: "Глеб" })
      .expect(201);
    const cardNumber = created.body.member.cardNumber as number;

    const accrual = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ cardNumber, storeId, amountMinor: 10_000, externalRef: "КАРТА-1" })
      .expect(201);
    expect(accrual.body.points).toBe(5);

    const unknown = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ cardNumber: 9_999_999, storeId, amountMinor: 10_000 })
      .expect(404);
    expect(unknown.body.message).toContain("not found");
  });

  it("imports assign card numbers continuing the tenant sequence", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79004000001", firstName: "Дарья" })
      .expect(201);
    expect(created.body.member.cardNumber).toBe(1_000_001);

    const staff = await employees.create({
      login: "ph-import",
      password: PASSWORD,
      fullName: "ProHook Import",
      role: "manager",
      tenantId: prohookId,
    });
    await imports.run({
      tenantId: prohookId,
      source: "teyca",
      fileName: "cards.xlsx",
      dryRun: false,
      createdBy: staff.id,
      rows: [
        {
          phone: "79004000002",
          lastName: "Ефимов",
          firstName: "Ефим",
          balance: 0,
          raw: { phone: "79004000002" },
        },
        {
          phone: "79004000003",
          lastName: "Жуков",
          firstName: "Жора",
          balance: 10,
          raw: { phone: "79004000003" },
        },
      ],
    });

    const imported = await request(app.getHttpServer())
      .get("/v1/members/search?name=Ефимов")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(imported.body.items).toHaveLength(1);
    expect(imported.body.items[0].cardNumber).toBe(1_000_002);

    const next = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79004000009", firstName: "Зина" })
      .expect(201);
    expect(next.body.member.cardNumber).toBe(1_000_004);
  });
});
