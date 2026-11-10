import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { Workbook } from "exceljs";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

/** Builds a Teyca-like clients export in memory. */
async function buildTeycaXlsx(rows: Record<string, unknown>[]): Promise<Buffer> {
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Клиенты");
  sheet.columns = [
    { header: "Телефон", key: "phone" },
    { header: "Фамилия", key: "last" },
    { header: "Имя", key: "first" },
    { header: "Баллы", key: "bonus" },
    { header: "user_id", key: "uid" },
  ];
  for (const row of rows) sheet.addRow(row);
  const data = await workbook.xlsx.writeBuffer();
  return Buffer.from(data);
}

describe("Migration import (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let prohookId: string;
  let bunkerId: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async (url: string, init?: { headers: Record<string, string> }) => {
        void url;
        if (init?.headers.Authorization !== "Bearer ms-test-token") {
          return { ok: false, status: 401, text: async () => "unauthorized" };
        }
        const payload = {
          rows: [
            {
              id: "ms-cp-1",
              name: "Смирнов Алексей",
              actualMobilePhone: "+7 927 100-20-30",
              bonusPoints: 320,
              bonusProgram: { meta: { href: "x" } },
            },
            {
              id: "ms-cp-2",
              name: "Козлова Дарья",
              phone: "89271002040",
              bonusPoints: 0,
            },
          ],
        };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      })
      .compile();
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
    prohookId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    adminToken = await login(app, "ph-admin");
  });

  it("teyca dry-run reports the plan without touching the database", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", last: "Иванов", first: "Иван", bonus: "150", uid: "t-1" },
      { phone: "89005556677", last: "Петров", first: "Пётр", bonus: 40 },
      { phone: "мусор", last: "Битая", first: "Строка", bonus: 5 },
    ]);
    const report = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=true`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
      .expect(201);

    expect(report.body.dryRun).toBe(true);
    expect(report.body.stats).toMatchObject({ total: 3, imported: 2, errors: 1 });
    expect(report.body.stats.openingPoints).toBe(190);
    expect(report.body.stats.sourceBalanceSum).toBe(195);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const membersCount = (await client`select count(*)::int as n from members`) as { n: number }[];
    await client.end();
    expect(membersCount[0].n).toBe(0); // nothing applied
  });

  it("teyca commit creates members with opening balances; re-run is a no-op", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", last: "Иванов", first: "Иван", bonus: "150", uid: "t-1" },
      { phone: "89005556677", bonus: 40 },
    ]);
    const committed = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx" })
      .expect(201);
    expect(committed.body.stats).toMatchObject({ total: 2, imported: 2, skipped: 0 });

    // Balances applied as import_opening entries.
    const card = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const memberId = card.body.items[0].id as string;
    const memberCard = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(memberCard.body.account.balancePoints).toBe(150);
    expect(memberCard.body.member.source).toBe("import_teyca");

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.items[0].entryType).toBe("import_opening");
    expect(history.body.items[0].reason).toContain("teyca.xlsx");

    // Re-running the same file: everything skipped, balances untouched.
    const rerun = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx" })
      .expect(201);
    expect(rerun.body.stats).toMatchObject({ total: 2, imported: 0, skipped: 2 });

    const after = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(after.body.account.balancePoints).toBe(150);

    // Batch reconciliation matches the plan.
    const reconciliation = await request(app.getHttpServer())
      .get(`/v1/imports/${committed.body.batchId}/reconciliation`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(reconciliation.body).toMatchObject({ openingEntries: 2, openingPointsSum: 190 });
  });

  it("file without a phone column is rejected with a clear message", async () => {
    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("x");
    sheet.columns = [
      { header: "Имя клиента", key: "name" },
      { header: "Баллы", key: "bonus" },
    ];
    sheet.addRow({ name: "Иванов", bonus: 10 });
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
    const response = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "bad.xlsx" })
      .expect(422);
    expect(String(response.body.message)).toContain("телефон");
  });

  it("moysklad import pulls counterparties with bonusPoints", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    try {
      const report = await request(app.getHttpServer())
        .post("/v1/imports/moysklad")
        .set("Authorization", `Bearer ${await loginSuper()}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(200);
      expect(report.body.stats).toMatchObject({ total: 2, imported: 2 });
      expect(report.body.stats.openingPoints).toBe(320);
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
    }

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const imported = (await client`
      select phone, external_refs->>'msCounterpartyId' as cp from members where tenant_id = ${bunkerId}`) as unknown as {
      phone: string;
      cp: string;
    }[];
    await client.end();
    expect(imported).toHaveLength(2);
    expect(imported.some((r) => r.cp === "ms-cp-1")).toBe(true);
  });

  it("tenant admin cannot import into a foreign network", async () => {
    const xlsx = await buildTeycaXlsx([{ phone: "79001112233", bonus: 10 }]);
    await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${bunkerId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "t.xlsx" })
      .expect(404);
  });

  async function loginSuper(): Promise<string> {
    const existing = await employees.findByLogin("root");
    if (!existing) {
      await employees.create({
        login: "root",
        password: PASSWORD,
        fullName: "Root",
        role: "super_admin",
      });
    }
    return login(app, "root");
  }
});
