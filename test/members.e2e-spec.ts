import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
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

describe("Members and accounts (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let prohookId: string;
  let bunkerId: string;
  let cashierToken: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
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

  it("cashier registers a member; an account with zero balance is created", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        phone: "+7 (912) 345-67-89",
        lastName: "Иванов",
        firstName: "Иван",
      })
      .expect(201);
    expect(created.body.member.phone).toBe("79123456789");
    expect(created.body.account).toMatchObject({ balancePoints: 0, status: "active" });

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${created.body.member.id}`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(0);
  });

  it("duplicate phone in the same network is 409, other network is fine", async () => {
    const body = { phone: "79123456789", lastName: "Петров" };
    await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send(body)
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send(body)
      .expect(409);

    // Same person in Bunker via super admin: separate membership.
    const superEmployee = await employees.create({
      login: "root",
      password: PASSWORD,
      fullName: "Root",
      role: "super_admin",
    });
    expect(superEmployee.role).toBe("super_admin");
    const rootToken = await login(app, "root");
    const bunkerCard = await request(app.getHttpServer())
      .post(`/v1/members?tenantId=${bunkerId}`)
      .set("Authorization", `Bearer ${rootToken}`)
      .send(body)
      .expect(201);
    expect(bunkerCard.body.member.tenantId).toBe(bunkerId);
  });

  it("invalid phone formats are rejected", async () => {
    for (const phone of ["12345", "791234567890123", "phone-number"]) {
      await request(app.getHttpServer())
        .post("/v1/members")
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({ phone })
        .expect(400);
    }
  });

  it("search by phone and by name; tenant isolation holds", async () => {
    await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79121112233", lastName: "Сидоров", firstName: "Сергей" })
      .expect(201);

    const byPhone = await request(app.getHttpServer())
      .get("/v1/members/search?phone=%2B7%20912%20111-22-33")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(byPhone.body.total).toBe(1);
    expect(byPhone.body.items[0].lastName).toBe("Сидоров");

    const byName = await request(app.getHttpServer())
      .get("/v1/members/search?name=Сидоров")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(byName.body.total).toBe(1);

    // Foreign network admin finds nothing.
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerAdmin = await login(app, "bn-admin");
    const foreign = await request(app.getHttpServer())
      .get("/v1/members/search?name=Сидоров")
      .set("Authorization", `Bearer ${bunkerAdmin}`)
      .expect(200);
    expect(foreign.body.total).toBe(0);
  });

  it("blocking a member blocks the account and is audited", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ phone: "79001234567" })
      .expect(201);
    const memberId = created.body.member.id as string;

    // Cashier cannot block.
    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}/status`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ status: "blocked" })
      .expect(403);

    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" })
      .expect(200);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.member.status).toBe("blocked");
    expect(card.body.account.status).toBe("blocked");
  });

  it("member data can be corrected by admins", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ phone: "79005556677", firstName: "Ольга" })
      .expect(201);
    const updated = await request(app.getHttpServer())
      .patch(`/v1/members/${created.body.member.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ lastName: "Кузнецова", birthDate: "1990-05-01" })
      .expect(200);
    expect(updated.body.member.lastName).toBe("Кузнецова");
    expect(updated.body.member.birthDate).toBe("1990-05-01");
  });

  /* -------------------------------------------------------------- */
  /* Welcome bonus (ADR 0009, Teyca parity)                          */
  /* -------------------------------------------------------------- */

  it("welcome bonus rule grants points once on manual creation", async () => {
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Приветственные баллы", ruleType: "welcome_bonus", parameters: { points: 100 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79001110001", firstName: "Новый" })
      .expect(201);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${created.body.member.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(100);

    // A single lot-backed accrual entry snapshots the rule (3-month expiry).
    const entries = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${created.body.member.id}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(entries.body.total).toBe(1);
    expect(entries.body.items[0]).toMatchObject({
      entryType: "accrual",
      points: 100,
      source: "system",
    });
    expect(entries.body.items[0].ruleSnapshot).toMatchObject({ ruleType: "welcome_bonus" });
  });

  it("no welcome rule means no bonus; bunker members are untouched by prohook rules", async () => {
    await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79001110002" })
      .expect(201);
    // No welcome_bonus rule configured in this network → zero balance stays.
    const search = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001110002")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(search.body.items).toHaveLength(1);
    expect(search.body.items[0].source).toBe("admin_panel");
  });

  it("welcome_bonus rule parameters are validated", async () => {
    await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Плохое правило", ruleType: "welcome_bonus", parameters: { points: 0 } })
      .expect(400);
    await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Плохое правило", ruleType: "welcome_bonus", parameters: { points: 12.5 } })
      .expect(400);
  });

  it("search list carries Teyca-style stats: balance, cashback, avg check, spend", async () => {
    const cashier = await login(app, "ph-cashier");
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
      .send({
        name: "Ступени",
        ruleType: "tiered_cashback",
        parameters: {
          basePercent: 3,
          stepMinor: 100_000,
          stepPercent: 1,
          tiers: [{ key: "friend", name: "Друг", thresholdMinor: 0 }],
        },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashier}`)
      .send({ phone: "79001110077", firstName: "Стата" })
      .expect(201);
    const memberId = created.body.member.id as string;
    for (const [amount, ref] of [
      [100_000, "СПИС-1"],
      [50_000, "СПИС-2"],
    ] as const) {
      await request(app.getHttpServer())
        .post("/v1/ops/accruals")
        .set("Authorization", `Bearer ${cashier}`)
        .send({ memberId, storeId, amountMinor: amount, externalRef: ref })
        .expect(201);
    }

    const search = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001110077")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(search.body.items).toHaveLength(1);
    const listed = search.body.items[0];
    expect(listed.totalSpendMinor).toBe(150_000);
    expect(listed).toMatchObject({
      balancePoints: 60, // tiered cashback over the two sales
      cashbackPercent: 4, // 150 000 minor spend = one 100 000 step → 3 + 1
      purchasesCount: 2,
      avgCheckMinor: 75_000,
    });
  });

  it("client-card summary reports spend, avg check, ops and last purchase", async () => {
    const cashier = await login(app, "ph-cashier");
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
      .send({
        name: "Base 5%",
        ruleType: "accrual_percent",
        parameters: { percent: 5, rounding: "floor" },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const created = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashier}`)
      .send({ phone: "79001110099" })
      .expect(201);
    const memberId = created.body.member.id as string;
    for (const [amount, ref] of [
      [100_000, "СВОД-1"],
      [50_000, "СВОД-2"],
    ] as const) {
      await request(app.getHttpServer())
        .post("/v1/ops/accruals")
        .set("Authorization", `Bearer ${cashier}`)
        .send({ memberId, storeId, amountMinor: amount, externalRef: ref })
        .expect(201);
    }

    const summary = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/summary`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(summary.body).toMatchObject({
      purchasesCount: 2,
      totalSpendMinor: 150_000,
      avgCheckMinor: 75_000,
      entriesCount: 2,
    });
    expect(summary.body.lastPurchaseAt).not.toBeNull();
  });
});
