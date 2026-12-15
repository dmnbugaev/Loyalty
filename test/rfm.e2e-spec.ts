import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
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
  if (response.status !== 200) {
    throw new Error(`login as ${loginName} failed: ${response.status}`);
  }
  return response.body.accessToken as string;
}

describe("RFM analysis (e2e, Teyca parity)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let tenantId: string;
  let bunkerId: string;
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
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;

    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "ProHook Admin",
      role: "tenant_admin",
      tenantId,
    });
    adminToken = await login(app, "ph-admin");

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

    const createMember = (phone: string) =>
      members.create({ phone }, tenantId, "import_teyca").then((card) => card.member.id);

    const sale = (memberId: string, amountMinor: number, ref: string, hoursAgo: number) =>
      request(app.getHttpServer())
        .post("/v1/ops/accruals")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          memberId,
          storeId,
          amountMinor,
          externalRef: ref,
          purchasedAt: new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString(),
        })
        .expect(201);

    // Champion: bought today, often, big sums.
    const champ = await createMember("79008880001");
    await sale(champ, 300_000, "РФМ-Ч1", 1);
    await sale(champ, 250_000, "РФМ-Ч2", 4);
    await sale(champ, 200_000, "РФМ-Ч3", 8);

    // Lost: single tiny purchase long ago.
    const lost = await createMember("79008880002");
    await sale(lost, 5_000, "РФМ-П1", 24 * 200);

    // Fresh member without purchases → «Новые».
    await createMember("79008880003");
  });

  it("auto mode segments champions, lost and newcomers", async () => {
    const report = await request(app.getHttpServer())
      .get("/v1/admin/rfm")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    expect(report.body.settings.mode).toBe("auto");
    expect(report.body.totalMembers).toBe(3);
    const byKey = Object.fromEntries(
      (report.body.segments as { key: string; count: number; codes: string[] }[]).map(
        (s) => [s.key, s],
      ),
    );
    expect(byKey.champions.count).toBe(1);
    expect(byKey.champions.codes).toContain("333");
    expect(byKey.lost.count).toBe(1);
    expect(byKey.new.count).toBe(1);
    const counted = (report.body.segments as { count: number }[]).reduce(
      (acc, s) => acc + s.count,
      0,
    );
    expect(counted).toBe(3);
  });

  it("manual thresholds move members between segments", async () => {
    const report = await request(app.getHttpServer())
      .post("/v1/admin/rfm/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        days: 360,
        mode: "manual",
        thresholds: {
          recencyLow: 30,
          recencyHigh: 60,
          frequencyLow: 1,
          frequencyHigh: 3,
          monetaryLow: 1_000_000, // nobody reaches 10 000 ₽ → everyone M=1
          monetaryHigh: 5_000_000,
        },
      })
      .expect(201);
    expect(report.body.mode).toBe("manual");

    const analysis = await request(app.getHttpServer())
      .get("/v1/admin/rfm")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(analysis.body.settings.mode).toBe("manual");
    // The champion is R3 F3 M1 → «Активные», not «Чемпионы».
    const byKey = Object.fromEntries(
      (analysis.body.segments as { key: string; count: number }[]).map((s) => [s.key, s.count]),
    );
    expect(byKey.champions).toBe(0);
    expect(byKey.active).toBe(1);
    // The stale buyer drops from «Потерянные» to «В спячке»: with a high
    // frequency floor his single purchase still scores F=2 (code 121).
    expect(byKey.sleeping).toBe(1);
    expect(byKey.lost).toBe(0);
  });

  it("segment members listing and tenant isolation", async () => {
    const members = await request(app.getHttpServer())
      .get("/v1/admin/rfm/members?segment=champions")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(members.body.total).toBe(1);
    expect(members.body.items[0]).toMatchObject({ phone: "79008880001", code: "333" });

    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerToken = await login(app, "bn-admin");
    const foreign = await request(app.getHttpServer())
      .get("/v1/admin/rfm")
      .set("Authorization", `Bearer ${bunkerToken}`)
      .expect(200);
    expect(foreign.body.totalMembers).toBe(0);
  });

  it("rejects unknown segment and invalid settings", async () => {
    await request(app.getHttpServer())
      .get("/v1/admin/rfm/members?segment=nonsense")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(400);
    await request(app.getHttpServer())
      .post("/v1/admin/rfm/settings")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ days: 5, mode: "auto" })
      .expect(400);
  });
});
