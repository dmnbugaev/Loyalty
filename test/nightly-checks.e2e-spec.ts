import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { NightlyChecksService } from "../src/cutover/nightly-checks.service.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

describe("Nightly checks (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let nightly: NightlyChecksService;
  let adminToken: string;
  let tenantId: string;
  let storeId: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
    tenants = app.get(TenantsService);
    nightly = app.get(NightlyChecksService);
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
    const login = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "ph-admin", password: PASSWORD });
    adminToken = login.body.accessToken as string;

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

    const member = await members.create(
      { phone: "79001112233", firstName: "Тест" },
      tenantId,
      "import_teyca",
    );
    memberId = member.member.id;

    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);
  });

  it("healthy ledger passes and is stored + surfaced in readiness", async () => {
    await nightly.runLedgerReconciliation();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`
      select ok, details from system_checks
      where kind = 'ledger_reconciliation' and tenant_id = ${tenantId}`) as {
      ok: boolean;
      details: { mismatchCount: number; lotsMismatchCount: number };
    }[];
    await client.end();
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(true);
    expect(rows[0].details).toMatchObject({ mismatchCount: 0, lotsMismatchCount: 0 });

    const readiness = await request(app.getHttpServer())
      .get("/v1/cutover/readiness")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(readiness.body.tenants[0].lastNightlyCheck).toMatchObject({ ok: true });
  });

  it("a balance corrupted outside the ledger fails the check", async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update accounts set balance_points = balance_points + 7`;
    await client.end();

    await nightly.runLedgerReconciliation();

    const client2 = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client2`
      select ok, details from system_checks
      where kind = 'ledger_reconciliation' and tenant_id = ${tenantId}`) as {
      ok: boolean;
      details: { mismatchCount: number; mismatches: unknown[] };
    }[];
    await client2.end();
    expect(rows[0].ok).toBe(false);
    expect(rows[0].details.mismatchCount).toBe(1);
    expect(rows[0].details.mismatches).toHaveLength(1);
  });
});
