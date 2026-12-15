import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { LedgerService } from "../src/ledger/ledger.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

/** Catalog pages the stub serves; tests mutate it to simulate changes. */
let catalogRows: Record<string, unknown>[] = [];

function productRow(
  id: string,
  name: string,
  minPrice: number | null,
  salePrice: number | null,
): Record<string, unknown> {
  return {
    id,
    name,
    article: `${id}-art`,
    ...(minPrice !== null ? { minPrice: { value: minPrice } } : {}),
    ...(salePrice !== null ? { salePrices: [{ value: salePrice }] } : {}),
  };
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

describe("MoySklad catalog and minimum prices (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let ledger: LedgerService;
  let bunkerId: string;
  let adminToken: string;
  let cashierToken: string;
  let storeId: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async (url: string, init?: { headers: Record<string, string> }) => {
        if (init?.headers.Authorization !== "Bearer ms-catalog-token") {
          return { ok: false, status: 401, text: async () => "unauthorized" };
        }
        if (url.includes("/entity/product")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ rows: catalogRows }),
          };
        }
        return { ok: false, status: 404, text: async () => "not found" };
      })
      .compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
    tenants = app.get(TenantsService);
    ledger = app.get(LedgerService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    catalogRows = [
      productRow("ms-juice-1", "Жижа ProHook Blue", 50_000, 55_000),
      productRow("ms-dev-1", "Устройство X", null, 30_000),
    ];

    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-catalog-token";
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;

    await employees.create({
      login: "b-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const cashier = await employees.create({
      login: "b-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId: bunkerId,
    });
    adminToken = await login(app, "b-admin");
    cashierToken = await login(app, "b-cashier");

    storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    await employees.setStoreAccess(cashier.id, [storeId]);

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Base 5%",
        ruleType: "accrual_percent",
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    const member = await members.create(
      { phone: "79001112233", firstName: "Тест" },
      bunkerId,
      "import_teyca",
    );
    memberId = member.member.id;

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      values (${memberId}, (select tenant_id from members where id = ${memberId}), 'telegram', ${`tg-${memberId}`}, now())`;
    await client.end();
  });

  afterAll(() => {
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
  });

  it("sync is dry-run by default, then commits and skips unchanged rows", async () => {
    const dry = await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId })
      .expect(201);
    expect(dry.body).toMatchObject({ created: 2, updated: 0, unchanged: 0, dryRun: true });

    const client0 = postgres(process.env.DATABASE_URL!, { max: 1 });
    const before = (await client0`select count(*)::int as n from moysklad_products`) as { n: number }[];
    await client0.end();
    expect(before[0].n).toBe(0);

    const committed = await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);
    expect(committed.body).toMatchObject({ created: 2, unchanged: 0, dryRun: false });

    const rerun = await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);
    expect(rerun.body).toMatchObject({ created: 0, unchanged: 2, archived: 0 });

    // A vanished product is archived, never deleted.
    catalogRows = [catalogRows[0]];
    const afterVanish = await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);
    expect(afterVanish.body).toMatchObject({ unchanged: 1, archived: 1 });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`
      select external_id, min_price_minor, archived_at is not null as archived
      from moysklad_products`) as {
      external_id: string;
      min_price_minor: string | number | null;
      archived: boolean;
    }[];
    await client.end();
    const juice = rows.find((r) => r.external_id === "ms-juice-1");
    const device = rows.find((r) => r.external_id === "ms-dev-1");
    expect(rows).toHaveLength(2);
    expect(Number(juice!.min_price_minor)).toBe(50_000);
    expect(juice!.archived).toBe(false);
    expect(device!.min_price_minor).toBeNull();
    expect(device!.archived).toBe(true);
  });

  it("cashier sees the catalog via the search endpoint", async () => {
    await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);

    const found = await request(app.getHttpServer())
      .get("/v1/moysklad/products?search=жижа")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(found.body).toHaveLength(1);
    expect(found.body[0]).toMatchObject({
      externalId: "ms-juice-1",
      minPriceMinor: 50_000,
      salePriceMinor: 55_000,
    });
  });

  it("redemption cannot discount a basket line below its minimum price", async () => {
    await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);

    // Balance: 5% of 20 000 ₽ = 1000 points.
    await accrueViaApi(2_000_000, "МС-001");

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [juice] = (await client`
      select id from moysklad_products where external_id = 'ms-juice-1'`) as { id: string }[];
    const [device] = (await client`
      select id from moysklad_products where external_id = 'ms-dev-1'`) as { id: string }[];
    await client.end();

    // Juice: 550 ₽, min 500 ₽ → 50 points of headroom ×2 = 100.
    // Device without a minimum price contributes nothing.
    const basket = [
      { productId: juice.id, qty: 2, unitPriceMinor: 55_000 },
      { productId: device.id, qty: 1, unitPriceMinor: 30_000 },
    ];

    // 101 points would push a juice below its minimum → rejected.
    const rejected = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 140_000,
        pointsRequested: 101,
        basket,
      })
      .expect(422);
    expect(String(rejected.body.message)).toContain("below_min_price");

    // Exactly the headroom is allowed and completes normally.
    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 140_000,
        pointsRequested: 100,
        basket,
      })
      .expect(201);
    expect(created.body.minPriceCapPoints).toBe(100);

    const completed = await ledger.completeRedemption(created.body.id);
    expect(completed.status).toBe("confirmed");

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(900);
  });

  it("basket with an unknown product is rejected before any state changes", async () => {
    await request(app.getHttpServer())
      .post("/v1/moysklad/products/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, dryRun: false })
      .expect(201);

    await accrueViaApi(2_000_000, "МС-002");

    const response = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 100_000,
        pointsRequested: 10,
        basket: [{ productId: "00000000-0000-7000-8000-000000000000", qty: 1, unitPriceMinor: 50_000 }],
      })
      .expect(404);
    expect(String(response.body.message)).toContain("каталоге");
  });

  it("sync without a configured token reports 503", async () => {
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    try {
      await request(app.getHttpServer())
        .post("/v1/moysklad/products/sync")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(503);
    } finally {
      process.env.MOYSKLAD_TOKEN_BUNKER = "ms-catalog-token";
    }
  });

  async function accrueViaApi(amountMinor: number, ref: string): Promise<void> {
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor, externalRef: ref })
      .expect(201);
  }
});
