import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Response as SuperAgentResponse } from "superagent";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

function binaryParser(
  res: SuperAgentResponse,
  callback: (err: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) {
    throw new Error(`login as ${loginName} failed: ${response.status}`);
  }
  return response.body.accessToken as string;
}

describe("Operations journal «Операции» (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let tenantId: string;
  let bunkerId: string;
  let adminToken: string;
  let cashierToken: string;
  let storeA: string;
  let storeB: string;
  let memberId: string;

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
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;

    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "ProHook Admin",
      role: "tenant_admin",
      tenantId,
    });
    const cashier = await employees.create({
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
    await employees.setStoreAccess(cashier.id, [storeA, storeB]);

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

    memberId = (
      await members.create({ phone: "79007770001", firstName: "Журнал" }, tenantId, "import_teyca")
    ).member.id;

    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000, externalRef: "ЖУР-1" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeB, amountMinor: 50_000, externalRef: "ЖУР-2" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: -20, reason: "испытательная корректировка журнала" })
      .expect(201);
  });

  it("lists ledger events plus client creation, newest first, with receipt amounts", async () => {
    const log = await request(app.getHttpServer())
      .get("/v1/admin/operations")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    expect(log.body.total).toBe(4);
    const actions = (log.body.items as { action: string }[]).map((row) => row.action);
    // Newest first: adjustment, accrual, accrual, member_created.
    expect(actions).toEqual(["adjustment", "accrual", "accrual", "member_created"]);

    const accrualWithReceipt = (log.body.items as { action: string; amountMinor: number | null }[]).find(
      (row) => row.action === "accrual" && row.amountMinor === 50_000,
    );
    expect(accrualWithReceipt).toBeTruthy();
    const creation = (log.body.items as { action: string; amountMinor: number | null; source: string | null }[]).find(
      (row) => row.action === "member_created",
    );
    expect(creation?.amountMinor).toBeNull();
    expect(creation?.source).toBeNull();
  });

  it("filters by action, store and phone fragment; tenant isolation holds", async () => {
    const byAction = await request(app.getHttpServer())
      .get("/v1/admin/operations?action=member_created")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(byAction.body.total).toBe(1);

    const byStore = await request(app.getHttpServer())
      .get(`/v1/admin/operations?storeId=${storeA}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(byStore.body.total).toBe(1);
    expect(byStore.body.items[0].storeName).toBe("Садовая");

    const byPhone = await request(app.getHttpServer())
      .get("/v1/admin/operations?q=7900777")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(byPhone.body.total).toBe(4);

    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerToken = await login(app, "bn-admin");
    const foreign = await request(app.getHttpServer())
      .get("/v1/admin/operations")
      .set("Authorization", `Bearer ${bunkerToken}`)
      .expect(200);
    expect(foreign.body.total).toBe(0);
  });

  it("rejects unknown action filter; exports XLSX with the same filters", async () => {
    await request(app.getHttpServer())
      .get("/v1/admin/operations?action=nonsense")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(400);

    const exportResponse = await request(app.getHttpServer())
      .get("/v1/admin/operations/export?action=accrual")
      .set("Authorization", `Bearer ${adminToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);
    expect(exportResponse.headers["content-type"]).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(exportResponse.headers["content-disposition"]).toMatch(
      /^attachment; filename="loya-operations-log-\d{4}-\d{2}-\d{2}\.xlsx"$/,
    );
    expect(Buffer.isBuffer(exportResponse.body)).toBe(true);
    expect((exportResponse.body as Buffer).length).toBeGreaterThan(1000);
  });
});
