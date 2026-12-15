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

// OTP delivery in this suite goes through the dev console sender — no network.
process.env.DEV_VERIFICATION_CONSOLE = "true";

const PASSWORD = "SuperSecret1!";
const SERVICE_TOKEN = "website-test-token-prohook";
const BUNKER_SERVICE_TOKEN = "website-test-token-bunker";
const TG_USER_ID = 888001;
const PHONE = "79005556677";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

async function sqlRows<T>(query: (client: postgres.Sql) => Promise<T>): Promise<T> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    return await query(client);
  } finally {
    await client.end();
  }
}

describe("Bot integration (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let membersService: MembersService;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;
  let storeId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    membersService = app.get(MembersService);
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
    await employees.create({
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

    const card = await membersService.create(
      { phone: PHONE, firstName: "Мария", lastName: "Иванова" },
      tenantId,
      "admin_panel",
    );
    memberId = card.member.id;

    // Cashiers operate only in their assigned stores (RBAC stage).
    await sqlRows((client) => client`
      insert into employee_store_access (employee_id, store_id)
      select id, ${storeId} from employees where login = 'ph-cashier'`);
  });

  function register(body: Record<string, unknown>, token = SERVICE_TOKEN) {
    return request(app.getHttpServer())
      .post("/v1/integrations/bot/register")
      .set("X-Service-Token", token)
      .send(body);
  }

  function loyalty(tenantSlug: string, telegramUserId: number, token = SERVICE_TOKEN) {
    return request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", token)
      .send({ tenantSlug, telegramUserId });
  }

  it("wrong or missing service token is 401", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", "wrong-token")
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(401);
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID })
      .expect(401);
    await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: PHONE,
    }, "wrong-token").expect(401);
  });

  it("unbound telegram gets not_bound pointing at the contact share button", async () => {
    const response = await loyalty("prohook", TG_USER_ID).expect(200);
    expect(response.body.status).toBe("not_bound");
    expect(response.body.message).toContain("Поделиться номером");
  });

  it("register creates member, account, identity and the counterparty outbox event", async () => {
    const response = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      username: "newbie",
      phone: "+7 (900) 777-88-99",
    }).expect(200);
    expect(response.body.status).toBe("created");
    expect(response.body.memberId).toBeTruthy();
    expect(typeof response.body.cardNumber).toBe("number");

    const rows = await sqlRows(async (client) => {
      const memberRows = await client`
        select id, tenant_id, source, card_number from members where phone = '79007778899'`;
      const accountRows = await client`
        select id, balance_points from accounts where member_id = ${response.body.memberId}`;
      const identityRows = await client`
        select tenant_id, provider, provider_user_id from member_identities
        where member_id = ${response.body.memberId}`;
      const outboxRows = await client`
        select event_type from outbox_events
        where event_type = 'member.sync_moysklad'
          and payload->>'memberId' = ${response.body.memberId}`;
      const tenantRows = await client`select id from tenants where slug = 'prohook'`;
      return { memberRows, accountRows, identityRows, outboxRows, tenantRows };
    });
    expect(rows.memberRows).toHaveLength(1);
    expect(rows.memberRows[0].source).toBe("miniapp_telegram");
    expect(rows.accountRows).toHaveLength(1);
    expect(Number(rows.accountRows[0].balance_points)).toBe(0); // no welcome bonus
    expect(rows.identityRows).toHaveLength(1);
    expect(rows.identityRows[0]).toMatchObject({
      provider: "telegram",
      provider_user_id: String(TG_USER_ID),
    });
    expect(rows.identityRows[0].tenant_id).toBe(rows.tenantRows[0].id);
    expect(rows.outboxRows).toHaveLength(1);

    // The new card is immediately visible to the bot.
    const snapshot = await loyalty("prohook", TG_USER_ID).expect(200);
    expect(snapshot.body.status).toBe("bound");
    expect(snapshot.body.member).toMatchObject({ phone: "79007778899" });
    expect(snapshot.body.account).toMatchObject({ balancePoints: 0, status: "active" });
  });

  it("register is idempotent: a repeat call binds nothing twice", async () => {
    const payload = {
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: "79007778899",
    };
    const first = await register(payload).expect(200);
    expect(first.body.status).toBe("created");
    const second = await register(payload).expect(200);
    expect(second.body.status).toBe("already_bound");
    expect(second.body.memberId).toBe(first.body.memberId);

    const counts = await sqlRows(async (client) => {
      const memberRows = await client`select id from members where phone = '79007778899'`;
      const accountRows = await client`
        select id from accounts where member_id = ${first.body.memberId}`;
      const identityRows = await client`
        select id from member_identities where provider_user_id = ${String(TG_USER_ID)}`;
      return { memberRows, accountRows, identityRows };
    });
    expect(counts.memberRows).toHaveLength(1);
    expect(counts.accountRows).toHaveLength(1);
    expect(counts.identityRows).toHaveLength(1);
  });

  it("register links an existing member found by phone without a duplicate", async () => {
    const response = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      username: "maria",
      phone: "+7 (900) 555-66-77",
    }).expect(200);
    expect(response.body.status).toBe("linked_existing");
    expect(response.body.memberId).toBe(memberId);

    const members = await sqlRows((client) =>
      client`select id from members where phone = ${PHONE}`,
    );
    expect(members).toHaveLength(1);

    const snapshot = await loyalty("prohook", TG_USER_ID).expect(200);
    expect(snapshot.body.status).toBe("bound");
    expect(snapshot.body.member).toMatchObject({ phone: PHONE, lastName: "Иванова" });
  });

  it("linked and repeated legacy members get one deduplicated MoySklad sync event", async () => {
    const legacyPhone = "79009990000";
    const legacy = await sqlRows(async (client) => {
      const [tenant] = await client`select id from tenants where slug = 'prohook'`;
      const [member] = await client`
        insert into members (tenant_id, phone, card_number, source, external_refs)
        values (${tenant.id}, ${legacyPhone}, 7654321, 'import_teyca', '{}'::jsonb)
        returning id, tenant_id`;
      await client`insert into accounts (member_id, tenant_id) values (${member.id}, ${member.tenant_id})`;
      return member;
    });

    const first = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: legacyPhone,
    }).expect(200);
    expect(first.body).toMatchObject({ status: "linked_existing", memberId: legacy.id });

    let events = await sqlRows((client) => client`
      select dedupe_key from outbox_events
      where event_type = 'member.sync_moysklad' and payload->>'memberId' = ${legacy.id}`);
    expect(events).toHaveLength(1);
    expect(events[0].dedupe_key).toBe(`member.sync_moysklad:${legacy.tenant_id}:${legacy.id}`);

    await sqlRows((client) => client`
      update outbox_events set status = 'failed', attempts = 5
      where event_type = 'member.sync_moysklad' and payload->>'memberId' = ${legacy.id}`);
    const second = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: legacyPhone,
    }).expect(200);
    expect(second.body).toMatchObject({ status: "already_bound", memberId: legacy.id });

    events = await sqlRows((client) => client`
      select dedupe_key from outbox_events
      where event_type = 'member.sync_moysklad' and payload->>'memberId' = ${legacy.id}`);
    expect(events).toHaveLength(1);
  });

  it("already-bound legacy member without an active event is scheduled again", async () => {
    await sqlRows(async (client) => {
      await client`
        insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
        select id, tenant_id, 'telegram', ${String(TG_USER_ID)}, now() from members where id = ${memberId}`;
      await client`delete from outbox_events where payload->>'memberId' = ${memberId}`;
    });

    const response = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: PHONE,
    }).expect(200);
    expect(response.body).toMatchObject({ status: "already_bound", memberId });

    const events = await sqlRows((client) => client`
      select dedupe_key from outbox_events
      where event_type = 'member.sync_moysklad' and payload->>'memberId' = ${memberId}`);
    expect(events).toHaveLength(1);
  });

  it("concurrent linking of an existing member is idempotent", async () => {
    const payload = {
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: PHONE,
    };
    const [a, b] = await Promise.all([register(payload), register(payload)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect([a.body.status, b.body.status].sort((x, y) => x.localeCompare(y))).toEqual(["already_bound", "linked_existing"]);
    expect(a.body.memberId).toBe(memberId);
    expect(b.body.memberId).toBe(memberId);

    const identities = await sqlRows((client) => client`
      select id from member_identities where member_id = ${memberId} and provider = 'telegram'`);
    expect(identities).toHaveLength(1);
  });

  it("register of a phone bound to another telegram is a conflict", async () => {
    await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: PHONE,
    }).expect(200);
    await register({
      tenantSlug: "prohook",
      telegramUserId: 888002,
      contactUserId: 888002,
      phone: PHONE,
    }).expect(409);
  });

  it("register rejects a contact shared on behalf of another user", async () => {
    await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: 999999,
      phone: "79007778899",
    }).expect(400);
  });

  it("register rejects an invalid phone", async () => {
    await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: "недоступен",
    }).expect(400);
  });

  it("one telegram can hold a card in each network, but only one per network", async () => {
    const prohookCard = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: "79007778899",
    }).expect(200);
    expect(prohookCard.body.status).toBe("created");

    const bunkerCard = await register(
      {
        tenantSlug: "bunker",
        telegramUserId: TG_USER_ID,
        contactUserId: TG_USER_ID,
        phone: "79007778899",
      },
      BUNKER_SERVICE_TOKEN,
    ).expect(200);
    expect(bunkerCard.body.status).toBe("created");
    expect(bunkerCard.body.memberId).not.toBe(prohookCard.body.memberId);

    // Second card in the same network is not created — the same one is returned.
    const again = await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: "79001110000", // even a different phone does not rebind
    }).expect(200);
    expect(again.body.status).toBe("already_bound");
    expect(again.body.memberId).toBe(prohookCard.body.memberId);

    const prohook = await loyalty("prohook", TG_USER_ID).expect(200);
    expect(prohook.body.status).toBe("bound");
    const bunker = await loyalty("bunker", TG_USER_ID, BUNKER_SERVICE_TOKEN).expect(200);
    expect(bunker.body.status).toBe("bound");
  });

  it("concurrent registration creates exactly one member and one identity", async () => {
    const payload = {
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: "79007778899",
    };
    const [a, b] = await Promise.all([register(payload), register(payload)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const statuses = [a.body.status as string, b.body.status as string].sort((x, y) =>
      x.localeCompare(y),
    );
    expect(statuses).toEqual(["already_bound", "created"]);
    expect(a.body.memberId).toBe(b.body.memberId);

    const counts = await sqlRows(async (client) => {
      const memberRows = await client`select id from members where phone = '79007778899'`;
      const identityRows = await client`
        select id from member_identities where provider_user_id = ${String(TG_USER_ID)}`;
      return { memberRows, identityRows };
    });
    expect(counts.memberRows).toHaveLength(1);
    expect(counts.identityRows).toHaveLength(1);
  });

  it("the staff-approval identity request endpoints are gone", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/identity-requests")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, phone: PHONE })
      .expect(404);
    await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({ tenantSlug: "prohook", initData: "x".repeat(120), phone: PHONE })
      .expect(404);
    await request(app.getHttpServer())
      .get("/v1/identity-requests")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(404);
  });

  it("bound member sees balance, history and pending redemption", async () => {
    await register({
      tenantSlug: "prohook",
      telegramUserId: TG_USER_ID,
      contactUserId: TG_USER_ID,
      phone: PHONE,
    }).expect(200);

    // Accrual 1000₽ → 50 points.
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);

    // Pending redemption request (OTP goes to the dev console here).
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);

    const response = await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "prohook", telegramUserId: TG_USER_ID, historyLimit: 5 })
      .expect(200);
    expect(response.body.status).toBe("bound");
    expect(response.body.account).toMatchObject({ balancePoints: 50 });
    expect(response.body.history).toHaveLength(1);
    expect(response.body.history[0]).toMatchObject({ entryType: "accrual", points: 50 });
    expect(response.body.pendingRedemption).toMatchObject({
      pointsRequested: 10,
      storeName: "Садовая",
    });
  });

  it("supports Telegram user ids above signed 32-bit", async () => {
    const largeId = 7_200_000_000;
    await register({
      tenantSlug: "prohook",
      telegramUserId: largeId,
      contactUserId: largeId,
      phone: "79009998877",
    }).expect(200);
    const response = await loyalty("prohook", largeId).expect(200);
    expect(response.body.status).toBe("bound");
    expect(response.body.member.phone).toBe("79009998877");
  });

  it("prohook token cannot read bunker members", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/bot/loyalty")
      .set("X-Service-Token", SERVICE_TOKEN)
      .send({ tenantSlug: "bunker", telegramUserId: TG_USER_ID })
      .expect(401); // the prohook token is not valid for bunker
  });
});
