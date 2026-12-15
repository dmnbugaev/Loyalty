import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import type { EmployeeRole } from "../src/auth/roles.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
import { StoresService } from "../src/stores/stores.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

describe("Staff roles and least privilege (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let stores: StoresService;
  let tenants: TenantsService;
  let prohookId: string;
  let bunkerId: string;
  let mainStoreId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
    stores = app.get(StoresService);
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
    mainStoreId = (
      await stores.create({ name: "Главный", address: "Главная, 1", city: "Саратов" }, prohookId)
    ).id;
  });

  async function addEmployee(role: EmployeeRole, loginName: string = role): Promise<string> {
    await employees.create({
      login: loginName,
      password: PASSWORD,
      fullName: loginName,
      role,
      tenantId: role === "super_admin" ? null : prohookId,
    });
    return login(loginName);
  }

  async function login(loginName: string): Promise<string> {
    const response = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: loginName, password: PASSWORD });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.accessToken as string;
  }

  function authorized(token: string) {
    return request.agent(app.getHttpServer()).set("Authorization", `Bearer ${token}`);
  }

  it.each(["tenant_admin", "director"] as const)("%s has full tenant access", async (role) => {
    const token = await addEmployee(role);

    await authorized(token).get("/v1/employees").expect(200);
    await authorized(token).get("/v1/admin/analytics").expect(200);
    await authorized(token).get("/v1/promotions").expect(200);
    await authorized(token).get("/v1/admin/operations").expect(200);
    await authorized(token)
      .post("/v1/moysklad/member-sync/retry")
      .send({ dryRun: true })
      .expect(200);
    await authorized(token)
      .patch(`/v1/tenants/${prohookId}`)
      .send({ settings: { programTerms: { name: "Лоя" } } })
      .expect(200);
  });

  it.each(["marketer", "smm"] as const)("%s manages promotions and aggregate analytics", async (role) => {
    const token = await addEmployee(role);

    const created = await authorized(token)
      .post("/v1/promotions")
      .send({
        title: `${role} promotion`,
        storeIds: [mainStoreId],
        rules: [{ ruleType: "accrual_percent", parameters: { percent: 5 } }],
      })
      .expect(201);
    await authorized(token)
      .patch(`/v1/promotions/${created.body.id}/status`)
      .send({ status: "active" })
      .expect(200);
    await authorized(token).post(`/v1/promotions/${created.body.id}/clone`).expect(201);
    await authorized(token).get("/v1/admin/analytics").expect(200);
    await authorized(token).get("/v1/admin/analytics/sales").expect(200);
    await authorized(token).get("/v1/admin/analytics/stats").expect(200);
    await authorized(token).get("/v1/admin/rfm").expect(200);
    await authorized(token).get("/v1/admin/rfm/settings").expect(200);
    await authorized(token).get("/v1/stores").expect(200);
  });

  it.each(["smm"] as const)("%s cannot read personal or administrative data", async (role) => {
    const token = await addEmployee(role);

    await authorized(token).get("/v1/members/search").expect(403);
    await authorized(token).get("/v1/employees").expect(403);
    await authorized(token).get("/v1/admin/operations").expect(403);
    await authorized(token).get("/v1/admin/export/members").expect(403);
    await authorized(token).get("/v1/admin/rfm/members?segment=champions").expect(403);
    await authorized(token).get("/v1/loyalty-rules").expect(403);
    await authorized(token).get("/v1/audit-logs").expect(403);
    await authorized(token)
      .post("/v1/admin/rfm/settings")
      .send({ days: 365, mode: "auto" })
      .expect(403);
    await authorized(token)
      .post(`/v1/ops/redemptions/${crypto.randomUUID()}/confirm`)
      .send({ code: "123456" })
      .expect(403);
  });

  it("marketer manages clients and balances but never sees the action history", async () => {
    const token = await addEmployee("marketer");
    const card = await members.create(
      { phone: "79005556677", firstName: "Мария", lastName: "Иванова" },
      prohookId,
      "import_teyca",
    );

    await authorized(token)
      .get("/v1/members/search?name=Мария")
      .expect(200);
    await authorized(token).get(`/v1/members/${card.member.id}`).expect(200);

    await authorized(token)
      .patch(`/v1/members/${card.member.id}`)
      .send({ phone: "+7 (900) 555-66-88", firstName: "Маря" })
      .expect(200);
    const updated = await authorized(token)
      .get(`/v1/members/${card.member.id}`)
      .expect(200);
    expect(updated.body.member.phone).toBe("79005556688");
    expect(updated.body.member.firstName).toBe("Маря");

    await authorized(token)
      .patch(`/v1/members/${card.member.id}`)
      .send({ phone: "not-a-phone" })
      .expect(400);
    const other = await members.create({ phone: "79005556699" }, prohookId, "import_teyca");
    await authorized(token)
      .patch(`/v1/members/${card.member.id}`)
      .send({ phone: other.member.phone })
      .expect(409);

    await authorized(token)
      .post("/v1/ops/adjustments")
      .send({ memberId: card.member.id, points: 10, reason: "Ошибка кассира — допначисление" })
      .expect(201);
    await authorized(token)
      .post("/v1/ops/adjustments")
      .send({ memberId: card.member.id, points: -5, reason: "Ошибочное начисление" })
      .expect(201);
    await authorized(token).get("/v1/admin/operations").expect(200);
    await authorized(token).get("/v1/admin/export/members").expect(200);
    await authorized(token).get("/v1/employees").expect(200);
    await authorized(token).get("/v1/audit-logs").expect(403);
  });

  it("promotion slots do not expose another tenant to marketing", async () => {
    const token = await addEmployee("marketer");
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into promotions (tenant_id, title, status)
      values (${bunkerId}, 'Other network promotion', 'active')`;
    await client.end();

    const response = await authorized(token).get("/v1/promotions/slots").expect(200);
    expect(response.body.byTenant).toEqual([]);
    const overview = await authorized(token).get("/v1/admin/analytics").expect(200);
    expect(overview.body.slots.byTenant).toEqual([]);
  });

  it("marketing overview does not expose recent customer operations", async () => {
    const token = await addEmployee("marketer");
    const card = await members.create({ phone: "79005556677" }, prohookId, "import_teyca");
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into ledger_entries
        (account_id, tenant_id, entry_type, points, balance_before, balance_after, source)
      values
        (${card.account.id}, ${prohookId}, 'accrual', 1, 0, 1, 'system')`;
    await client.end();

    const response = await authorized(token).get("/v1/admin/analytics").expect(200);
    expect(response.body.recentEntries).toEqual([]);
  });

  it("no employee role can create a member from the staff API", async () => {
    for (const role of ["tenant_admin", "director", "marketer", "smm", "cashier"] as const) {
      const token = await addEmployee(role);
      await authorized(token).post("/v1/members").send({ phone: "79005556677" }).expect(404);
    }
  });

  it("cashier gets exact member lookup and a minimal member DTO", async () => {
    const token = await addEmployee("cashier");
    const card = await members.create(
      { phone: "79005556677", firstName: "Мария", lastName: "Иванова" },
      prohookId,
      "import_teyca",
    );

    const found = await authorized(token).get(`/v1/members/${card.member.id}`).expect(200);
    expect(found.body.member.externalRefs).toBeUndefined();
    expect(found.body.member.phone).toBeDefined();
    expect(found.body.account.balancePoints).toBeDefined();
    await authorized(token).get("/v1/members/search?name=Мария").expect(403);
    await authorized(token).get("/v1/members/search").expect(403);
    await authorized(token).get("/v1/members/search?card=abc").expect(400);
    const exact = await authorized(token)
      .get(`/v1/members/search?card=${card.member.cardNumber}`)
      .expect(200);
    expect(exact.body.items).toHaveLength(1);
    expect(exact.body.items[0].externalRefs).toBeUndefined();
    expect(exact.body.items[0].birthDate).toBeUndefined();
    expect(exact.body.items[0].totalSpendMinor).toBeUndefined();
  });

  it("cashier sees only assigned stores and cannot operate without an assignment", async () => {
    const token = await addEmployee("cashier");
    const [cashier] = await employees.list(prohookId);
    await employees.setStoreAccess(cashier.id, [mainStoreId]);

    const assigned = await authorized(token).get("/v1/stores").expect(200);
    expect(assigned.body.map((store: { id: string }) => store.id)).toEqual([mainStoreId]);

    await employees.setStoreAccess(cashier.id, []);
    const card = await members.create({ phone: "79005556677" }, prohookId, "import_teyca");
    await authorized(token)
      .post("/v1/ops/accruals/preview")
      .send({ memberId: card.member.id, storeId: mainStoreId, amountMinor: 100_000 })
      .expect(403);
  });

  it("operations reject a store from the member's other network even for super admin", async () => {
    const token = await addEmployee("super_admin");
    const bunkerStore = await stores.create(
      { name: "Бункер", address: "Бункерная, 1", city: "Саратов" },
      bunkerId,
    );
    const card = await members.create({ phone: "79005556677" }, prohookId, "import_teyca");

    const response = await authorized(token)
      .post("/v1/ops/accruals/preview")
      .send({ memberId: card.member.id, storeId: bunkerStore.id, amountMinor: 100_000 })
      .expect(404);
    expect(response.body.message).toContain("Store not found in this network");
  });

  it("accrual cannot link another cashier's redemption or another store", async () => {
    await addEmployee("cashier", "cashier-a");
    const tokenB = await addEmployee("cashier", "cashier-b");
    const storeB = await stores.create(
      { name: "Курский", address: "Курская, 3", city: "Саратов" },
      prohookId,
    );
    const staff = await employees.list(prohookId);
    const cashierA = staff.find((employee) => employee.login === "cashier-a")!;
    const cashierB = staff.find((employee) => employee.login === "cashier-b")!;
    await employees.setStoreAccess(cashierA.id, [mainStoreId, storeB.id]);
    await employees.setStoreAccess(cashierB.id, [storeB.id]);
    const card = await members.create({ phone: "79005556677" }, prohookId, "import_teyca");
    const redemptionId = crypto.randomUUID();
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into redemption_requests
        (id, account_id, tenant_id, store_id, employee_id, purchase_amount_minor,
         points_requested, status, expires_at)
      values
        (${redemptionId}, ${card.account.id}, ${prohookId}, ${mainStoreId}, ${cashierA.id},
         10000, 10, 'confirmed', now() + interval '3 minutes')`;
    await client.end();

    await authorized(tokenB)
      .post("/v1/ops/accruals")
      .send({
        memberId: card.member.id,
        storeId: storeB.id,
        amountMinor: 10000,
        redemptionRequestId: redemptionId,
      })
      .expect(403);

    const tokenA = await login("cashier-a");
    await authorized(tokenA)
      .post("/v1/ops/accruals")
      .send({
        memberId: card.member.id,
        storeId: storeB.id,
        amountMinor: 10000,
        redemptionRequestId: redemptionId,
      })
      .expect(422);
  });

  it("cashier cannot read full ledger or account summary", async () => {
    const token = await addEmployee("cashier");
    const card = await members.create({ phone: "79005556677" }, prohookId, "import_teyca");

    await authorized(token).get(`/v1/ops/accounts/${card.member.id}/entries`).expect(403);
    await authorized(token).get(`/v1/ops/accounts/${card.member.id}/summary`).expect(403);
    await authorized(token)
      .post(`/v1/ops/redemptions/${crypto.randomUUID()}/confirm`)
      .send({ code: "1234" })
      .expect(400);
  });

  it("only one active singleton role is allowed per tenant", async () => {
    await addEmployee("director", "director-one");
    await expect(
      employees.create({
        login: "director-two",
        password: PASSWORD,
        fullName: "Second director",
        role: "director",
        tenantId: prohookId,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("role changes apply to an already issued token", async () => {
    const token = await addEmployee("tenant_admin");
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update employees set role = 'cashier' where login = 'tenant_admin'`;
    await client.end();

    await authorized(token).get("/v1/employees").expect(403);
  });
});
