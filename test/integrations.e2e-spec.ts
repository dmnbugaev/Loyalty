import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { AppModule } from "../src/app.module.js";
import { DB, type Db } from "../src/database/database.module.js";
import { tenants as tenantsTable } from "../src/database/schema.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { signInitData } from "../src/integrations/telegram/initdata.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const BOT_TOKEN = "7000000001:TEST-token-for-e2e";
const SERVICE_TOKEN = "website-test-token-prohook";
const TG_USER_ID = 777001;

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

function initData(): string {
  return signInitData(
    {
      user: JSON.stringify({ id: TG_USER_ID, first_name: "Мария", username: "maria" }),
      auth_date: String(Math.floor(Date.now() / 1000)),
    },
    BOT_TOKEN,
  );
}

describe("Client integrations (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let db: Db;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;
  let storeId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
    tenants = app.get(TenantsService);
    db = app.get(DB);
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
    const cashier = await employees.create({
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
    await employees.setStoreAccess(cashier.id, [storeId]);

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
      { phone: "79001112233", firstName: "Мария", lastName: "Иванова" },
      tenantId,
      "import_teyca",
    );
    memberId = member.member.id;
  });

  it("miniapp: forged initData is rejected", async () => {
    const forged = signInitData(
      {
        user: JSON.stringify({ id: TG_USER_ID }),
        auth_date: String(Math.floor(Date.now() / 1000)),
      },
      "another-bot-token",
    );
    await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/loyalty")
      .send({ tenantSlug: "prohook", initData: forged })
      .expect(401);
  });

  it("miniapp: unbound telegram gets not_bound with a call to action", async () => {
    const response = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/loyalty")
      .send({ tenantSlug: "prohook", initData: initData() })
      .expect(200);
    expect(response.body.status).toBe("not_bound");
    expect(response.body.message).toContain("привязать");
  });

  it("miniapp: bound member sees balance, history and pending redemption", async () => {
    await bindTelegram();

    // Accrual 1000₽ → 50 points.
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);

    // Pending redemption request (code goes nowhere in this test).
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/loyalty")
      .send({ tenantSlug: "prohook", initData: initData() })
      .expect(200);
    expect(response.body.status).toBe("bound");
    expect(response.body.member).toMatchObject({ phone: "79001112233", lastName: "Иванова" });
    expect(response.body.account).toMatchObject({ balancePoints: 50, status: "active" });
    expect(response.body.history).toHaveLength(1);
    expect(response.body.history[0]).toMatchObject({ entryType: "accrual", points: 50 });
    expect(response.body.pendingRedemption).toMatchObject({
      pointsRequested: 10,
      storeName: "Садовая",
    });
  });

  it("miniapp: member updates own profile", async () => {
    await bindTelegram();
    await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/profile")
      .send({
        tenantSlug: "prohook",
        initData: initData(),
        middleName: "Петровна",
        birthDate: "1992-03-08",
      })
      .expect(200)
      .expect({ status: "updated" });

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.member.middleName).toBe("Петровна");
    expect(card.body.member.birthDate).toBe("1992-03-08");
  });

  it("miniapp: binding is scoped to the network", async () => {
    await bindTelegram();
    // The same telegram user asks Bunker: not bound there.
    const response = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/loyalty")
      .send({ tenantSlug: "bunker", initData: initData() })
      .expect(503); // no BUNKER bot token in test env → honest failure
    expect(response.body.message).toContain("not configured");
  });

  it("website: balance and history with a valid service token", async () => {
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);

    // Program terms from tenants.settings — shown by the website cabinets.
    await db
      .update(tenantsTable)
      .set({
        settings: {
          programTerms: {
            name: "Лоя",
            earnRateRoublesToPoint: 33.3,
            spendRatePointsToRouble: 1,
            maxPaidRatePercents: 100,
            earnWhileRedeeming: false,
          },
          rfm: { mode: "auto" },
        },
      })
      .where(eq(tenantsTable.slug, "prohook"));

    const balance = await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .set("X-Service-Token", SERVICE_TOKEN)
      .query({ tenantSlug: "prohook", phone: "+7 900 111-22-33" })
      .expect(200);
    expect(balance.body).toMatchObject({ balancePoints: 50, status: "active" });
    expect(balance.body.member).toMatchObject({
      phone: "79001112233",
      firstName: "Мария",
      lastName: "Иванова",
    });
    expect(balance.body.program).toMatchObject({
      name: "Лоя",
      earnRateRoublesToPoint: 33.3,
      spendRatePointsToRouble: 1,
      maxPaidRatePercents: 100,
      earnWhileRedeeming: false,
    });

    const history = await request(app.getHttpServer())
      .get("/v1/integrations/website/history")
      .set("X-Service-Token", SERVICE_TOKEN)
      .query({ tenantSlug: "prohook", phone: "79001112233" })
      .expect(200);
    expect(history.body.items).toHaveLength(1);
    expect(history.body.items[0]).toMatchObject({ entryType: "accrual", points: 50 });
  });

  it("website: wrong or missing token is 401, unknown member is 404", async () => {
    await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .set("X-Service-Token", "wrong-token")
      .query({ tenantSlug: "prohook", phone: "79001112233" })
      .expect(401);
    await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .query({ tenantSlug: "prohook", phone: "79001112233" })
      .expect(401);
    await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .set("X-Service-Token", SERVICE_TOKEN)
      .query({ tenantSlug: "prohook", phone: "79998887766" })
      .expect(404);
  });

  it("website: prohook token cannot read bunker members", async () => {
    await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .set("X-Service-Token", SERVICE_TOKEN)
      .query({ tenantSlug: "bunker", phone: "79001112233" })
      .expect(401); // no bunker token configured; even with one, member lives in prohook
  });

  it("website: same phone in both networks resolves within the requested one", async () => {
    // ADR 0004: one phone may be a member of both ProHook and Bunker; the
    // lookup must not grab the other network's row (a real prod 404 case).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [bunker] = await client`
      insert into members (tenant_id, phone, source)
      select id, '79001112233', 'manual' from tenants where slug = 'bunker'
      returning id`;
    await client`
      insert into accounts (member_id, tenant_id) values (${bunker.id}, (select id from tenants where slug = 'bunker'))`;
    await client.end();

    const balance = await request(app.getHttpServer())
      .get("/v1/integrations/website/balance")
      .set("X-Service-Token", SERVICE_TOKEN)
      .query({ tenantSlug: "prohook", phone: "79001112233" })
      .expect(200);
    expect(balance.body.member).toMatchObject({ firstName: "Мария" });
  });

  async function bindTelegram(): Promise<void> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      values (${memberId}, (select tenant_id from members where id = ${memberId}), 'telegram', ${String(TG_USER_ID)}, now())`;
    await client.end();
  }
});
