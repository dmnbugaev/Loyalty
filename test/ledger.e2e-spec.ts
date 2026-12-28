import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { LedgerService } from "../src/ledger/ledger.service.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

describe("Ledger engine (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let ledger: LedgerService;
  let members: MembersService;
  let tenantId: string;
  let storeId: string;
  let adminToken: string;
  let cashierToken: string;
  let cashierId: string;
  let memberId: string;
  let accountId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    ledger = app.get(LedgerService);
    members = app.get(MembersService);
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
    const cashier = await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId,
    });
    cashierId = cashier.id;
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");

    storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    await employees.setStoreAccess(cashierId, [storeId]);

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

    const member = await members.create(
      { phone: "79001112233", firstName: "Тест" },
      tenantId,
      "import_teyca",
    );
    memberId = member.member.id;
    accountId = member.account.id;

    // Stage C: redemptions require a bound messenger identity.
    await bindTelegramIdentity(memberId);
  });

  async function bindTelegramIdentity(memberId: string): Promise<void> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      values (${memberId}, (select tenant_id from members where id = ${memberId}), 'telegram', ${`tg-${memberId}`}, now())`;
    await client.end();
  }

  it("accrues 5% of a 1000₽ purchase exactly", async () => {
    const result = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000, externalRef: "ЧЕК-001" })
      .expect(201);

    expect(result.body.points).toBe(50);
    expect(result.body.entry.balanceBefore).toBe(0);
    expect(result.body.entry.balanceAfter).toBe(50);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(50);
  });

  it("replays an idempotent accrual without duplicating points", async () => {
    const body = {
      memberId,
      storeId,
      amountMinor: 100_000,
      externalRef: "ЧЕК-002",
      idempotencyKey: "idem-accrual-1",
    };
    const first = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send(body)
      .expect(201);
    const second = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send(body)
      .expect(201);

    expect(second.body.replay).toBe(true);
    expect(second.body.entry.id).toBe(first.body.entry.id);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`select count(*)::int as n from ledger_entries`) as { n: number }[];
    await client.end();
    expect(entries[0].n).toBe(1);
  });

  it("archives every ledger entry as a points.* domain event (ADR 0015)", async () => {
    const accrual = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000, externalRef: "ЧЕК-EVT" })
      .expect(201);

    // Outbox delivery is async (kick after the HTTP response); under a full
    // parallel suite run the worker's 3s tick can lag, so poll generously.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    let rows: { event_type: string; tenant_id: string; ledger_entry_id: string }[] = [];
    for (let i = 0; i < 200 && rows.length === 0; i += 1) {
      rows = (await client`
        select event_type, tenant_id, ledger_entry_id
        from domain_events`) as typeof rows;
      if (rows.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await client.end();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_type: "points.accrual",
      tenant_id: tenantId,
      ledger_entry_id: accrual.body.entry.id,
    });
  });

  it("rejects a reused receipt for a different member", async () => {
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000, externalRef: "ЧЕК-003" })
      .expect(201);

    const other = await members.create({ phone: "79004445566" }, tenantId, "import_teyca");

    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId: other.member.id, storeId, amountMinor: 50_000, externalRef: "ЧЕК-003" })
      .expect(409);
  });

  it("refuses accrual without an active rule", async () => {
    await truncateRulesOnly();
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(422);
  });

  async function truncateRulesOnly(): Promise<void> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`truncate table loyalty_rules cascade`;
    await client.end();
  }

  it("tiny purchase accrues zero points without a ledger entry", async () => {
    const result = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 1_000, externalRef: "ЧЕК-004" })
      .expect(201);
    expect(result.body.points).toBe(0);
    expect(result.body.entry).toBeNull();
  });

  it("blocked member cannot accrue", async () => {
    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "blocked" })
      .expect(200);
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(409);
  });

  it("cashier without store access is rejected", async () => {
    const otherStore = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Вторая", address: "ул. Вторая, 2", city: "Саратов" })
        .expect(201)
    ).body.id as string;

    await employees.setStoreAccess(cashierId, [storeId]);
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId: otherStore, amountMinor: 100_000 })
      .expect(403);
  });

  it("redemption request respects caps; completion moves the balance", async () => {
    await accrueViaApi(100_000, "ЧЕК-010");

    const cap = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Cap 50%",
        ruleType: "redemption_cap",
        parameters: { maxPercentOfPurchase: 50 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${cap.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    // 30 points on a 400₽ purchase: 50% cap = 200 points, ok.
    const ok = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 40_000, pointsRequested: 30 })
      .expect(201);
    expect(ok.body.status).toBe("pending_verification");

    const completed = await ledger.completeRedemption(ok.body.id);
    expect(completed.status).toBe("confirmed");

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(20);
  });

  it("two concurrent completions cannot double-spend the same balance", async () => {
    await accrueViaApi(100_000, "ЧЕК-020"); // balance 50

    const createBody = { memberId, storeId, purchaseAmountMinor: 100_000 };
    const first = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ ...createBody, pointsRequested: 40 })
      .expect(201);
    const second = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ ...createBody, pointsRequested: 40 })
      .expect(201);

    const results = await Promise.allSettled([
      ledger.completeRedemption(first.body.id),
      ledger.completeRedemption(second.body.id),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const balances = (await client`select balance_points from accounts where id = ${accountId}`) as {
      balance_points: number;
    }[];
    const sums = (
      await client`select coalesce(sum(points), 0)::int as s from ledger_entries where account_id = ${accountId}`
    ) as { s: number }[];
    await client.end();
    expect(balances[0].balance_points).toBe(10);
    expect(sums[0].s).toBe(10);
  });

  it("refund reverses an accrual once; double refund is rejected", async () => {
    const accrual = await accrueViaApi(100_000, "ЧЕК-030");
    expect(accrual.entry).not.toBeNull();
    const entryId = accrual.entry!.id;

    const refunded = await request(app.getHttpServer())
      .post("/v1/ops/refunds")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ accrualEntryId: entryId, reason: "Возврат покупки по чеку" })
      .expect(201);
    expect(refunded.body.points).toBe(-50);

    await request(app.getHttpServer())
      .post("/v1/ops/refunds")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ accrualEntryId: entryId, reason: "Повторный возврат" })
      .expect(409);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(0);
  });

  it("manual adjustment moves the balance and keeps history", async () => {
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: 15, reason: "Бонус за участие в опросе" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: -5, reason: "Корректировка ошибки кассира" })
      .expect(201);
    // Would go negative.
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: -100, reason: "Слишком много" })
      .expect(409);

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.total).toBe(2);
    expect(history.body.items[0].entryType).toBe("adjustment");

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(10);
  });

  it("concurrent adjustments with one idempotency key apply only once", async () => {
    const body = {
      memberId,
      points: 15,
      reason: "Сверка перед переходом",
      idempotencyKey: "reconcile-ms:test:member-1:snapshot-1",
    };
    const [first, second] = await Promise.all([
      request(app.getHttpServer())
        .post("/v1/ops/adjustments")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(body)
        .expect(201),
      request(app.getHttpServer())
        .post("/v1/ops/adjustments")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(body)
        .expect(201),
    ]);
    expect(second.body.id).toBe(first.body.id);

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.total).toBe(1);
    expect(await cardBalance()).toBe(15);
  });

  it("rejects an adjustment replay with a different points payload", async () => {
    const body = {
      memberId,
      points: 15,
      reason: "Сверка перед переходом",
      idempotencyKey: "reconcile-ms:test:member-1:snapshot-conflict",
    };
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send(body)
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ ...body, points: 20 })
      .expect(409);

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.total).toBe(1);
    expect(await cardBalance()).toBe(15);
  });

  it("balance always equals the sum of ledger entries (invariant)", async () => {
    await accrueViaApi(100_000, "ЧЕК-040");
    await accrueViaApi(50_000, "ЧЕК-041");
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: 7, reason: "Добровольная компенсация" })
      .expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const mismatched = (
      await client`
        select a.id from accounts a
        join (select account_id, sum(points)::int s from ledger_entries group by account_id) l
          on l.account_id = a.id
        where a.balance_points <> l.s`
    ) as { id: string }[];
    await client.end();
    expect(mismatched).toHaveLength(0);
  });

  it("expired redemption request cannot be completed", async () => {
    await accrueViaApi(100_000, "ЧЕК-050");
    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update redemption_requests set expires_at = now() - interval '1 minute' where id = ${created.body.id}`;
    await client.end();

    await expect(ledger.completeRedemption(created.body.id)).rejects.toMatchObject({
      status: 409,
    });

    const expiredCount = await ledger.expireDue();
    expect(expiredCount).toBeGreaterThanOrEqual(1);
  });

  it("tiered cashback: 3% base, 4% once the monthly spend crosses 3000₽", async () => {
    await activateTieredRule();

    // 1500 ₽ at the base 3% = 45 points
    const first = await accrueViaApi(150_000, "ЛОЯ-001");
    expect(first.points).toBe(45);
    // Another 1500 ₽: the month reached 3000 ₽, this purchase pays 4% = 60
    const second = await accrueViaApi(150_000, "ЛОЯ-002");
    expect(second.points).toBe(60);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const stats = (await client`
      select spend_minor, purchases_count from member_period_stats
      where member_id = ${memberId}`) as { spend_minor: number; purchases_count: number }[];
    await client.end();
    expect(Number(stats[0].spend_minor)).toBe(300_000);
    expect(stats[0].purchases_count).toBe(2);
  });

  it("tiered cashback snapshots the personal percent and spend", async () => {
    await activateTieredRule();

    const response = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 300_000, externalRef: "ЛОЯ-003" })
      .expect(201);

    // The purchase that completes the step is itself paid at 4%
    expect(response.body.points).toBe(120);
    expect(response.body.entry.ruleSnapshot.cashback).toMatchObject({
      cashbackPercent: 4,
      spendSoFarMinor: 300_000,
    });
  });

  it("fixed cashback override replaces the tiered percent", async () => {
    await activateTieredRule();

    // Personal fixed 10% beats the tiered 3% base (1500 ₽ → 150 points).
    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ fixedCashbackPercent: 10 })
      .expect(200);

    const accrualResponse = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 150_000, externalRef: "ФИКС-001" })
      .expect(201);
    expect(accrualResponse.body.points).toBe(150);
    expect(accrualResponse.body.entry.ruleSnapshot.cashback).toMatchObject({
      cashbackPercent: 10,
      fixedCashbackPercent: 10,
    });

    // The cashier preview mirrors the accrual.
    const preview = await request(app.getHttpServer())
      .post("/v1/ops/accruals/preview")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(200);
    expect(preview.body.cashbackPercent).toBe(10);

    // Resetting to null returns the member to the tiered percent (3% base).
    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ fixedCashbackPercent: null })
      .expect(200);
    const base = await accrueViaApi(100_000, "ФИКС-002");
    expect(base.points).toBe(30);

    // Out-of-range values are rejected by validation.
    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ fixedCashbackPercent: 31 })
      .expect(400);
  });

  it("replayed receipt does not double-count the monthly spend", async () => {
    await activateTieredRule();

    await accrueViaApi(300_000, "ЛОЯ-004");
    const replay = await accrueViaApi(300_000, "ЛОЯ-004");
    expect(replay.points).toBe(120);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const stats = (await client`
      select spend_minor, purchases_count from member_period_stats
      where member_id = ${memberId}`) as { spend_minor: number; purchases_count: number }[];
    await client.end();
    expect(Number(stats[0].spend_minor)).toBe(300_000);
    expect(stats[0].purchases_count).toBe(1);
  });

  it("skipAccrual records the purchase and the spend but pays no points", async () => {
    await ledger.adjust({
      tenantId,
      accountId,
      employeeId: cashierId,
      points: 500,
      reason: "seed",
      idempotencyKey: "skip-accrual-seed",
    });
    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 200_000, pointsRequested: 300 })
      .expect(201);
    await ledger.completeRedemption(created.body.id);

    const noEarn = () =>
      ledger.accrue({
        tenantId,
        accountId,
        memberId,
        storeId,
        employeeId: null,
        amountMinor: 100_000,
        externalRef: "ms:retaildemand:no-earn",
        redemptionRequestId: created.body.id,
        skipAccrual: true,
        idempotencyKey: "moysklad:retaildemand:no-earn",
        source: "system",
      });
    const result = await noEarn();
    expect(result).toEqual({ replay: false, points: 0, entry: null });

    // The redemption burned (500 − 300); no accrual entry was written.
    const card = await members.findById(memberId);
    expect(card.account.balancePoints).toBe(200);
    const entries = await ledger.entriesForAccount(accountId, 1, 50);
    expect(entries.items.filter((entry) => entry.entryType === "accrual")).toHaveLength(0);

    // The money part still moves the monthly spend (ADR 0028, owner call).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const stats = (await client`
      select spend_minor, purchases_count from member_period_stats
      where member_id = ${memberId}`) as { spend_minor: number; purchases_count: number }[];
    expect(Number(stats[0].spend_minor)).toBe(100_000);
    expect(stats[0].purchases_count).toBe(1);

    // A replay is an honest replay — one purchase, one bump.
    const replay = await noEarn();
    expect(replay).toEqual({ replay: true, points: 0, entry: null });
    const stats2 = (await client`
      select purchases_count from member_period_stats
      where member_id = ${memberId}`) as { purchases_count: number }[];
    await client.end();
    expect(stats2[0].purchases_count).toBe(1);
  });

  it("expiry sweeper burns overdue lots once and keeps the invariant", async () => {
    // 50 points earned now, then artificially aged into an overdue lot
    const accrual = await accrueViaApi(100_000, "ГОДН-001");
    expect(accrual.points).toBe(50);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client.begin(async (tx) => {
      await tx`select set_config('loyalty.allow_ledger_mutation', 'on', true)`;
      await tx`update point_lots set expires_at = now() - interval '1 day'`;
    });
    await client.end();

    const first = await ledger.expireDueLots();
    expect(first).toMatchObject({ accounts: 1, pointsExpired: 50 });

    const after = (await cardBalance()) as number;
    expect(after).toBe(0);

    // Idempotent: a second run finds nothing to burn.
    const second = await ledger.expireDueLots();
    expect(second).toMatchObject({ accounts: 0, pointsExpired: 0 });

    const client2 = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client2`
      select entry_type, points, reason from ledger_entries order by created_at`) as {
      entry_type: string;
      points: number;
      reason: string | null;
    }[];
    const lots = (await client2`
      select status, remaining_points, expired_entry_id is not null as has_entry from point_lots`) as {
      status: string;
      remaining_points: number;
      has_entry: boolean;
    }[];
    await client2.end();
    expect(entries).toHaveLength(2);
    expect(entries[1].entry_type).toBe("expire");
    expect(entries[1].points).toBe(-50);
    expect(entries[1].reason).toContain("Истёк срок годности");
    expect(lots[0]).toMatchObject({ status: "expired", remaining_points: 0, has_entry: true });
  });

  it("redemption spends the oldest lots first (FIFO)", async () => {
    await accrueViaApi(100_000, "FIFO-001"); // lot A: 50 points
    await accrueViaApi(100_000, "FIFO-002"); // lot B: 50 points

    // Age lot A behind lot B: A expires earlier.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client.begin(async (tx) => {
      await tx`select set_config('loyalty.allow_ledger_mutation', 'on', true)`;
      await tx`update point_lots set expires_at = now() + interval '10 days'
        where earned_period = (select min(earned_period) from point_lots)`;
    });
    await client.end();

    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 60 })
      .expect(201);
    await ledger.completeRedemption(created.body.id);

    const client2 = postgres(process.env.DATABASE_URL!, { max: 1 });
    const lots = (await client2`
      select remaining_points from point_lots order by expires_at`) as {
      remaining_points: number;
    }[];
    await client2.end();
    // The oldest lot burned completely, the newest holds the rest.
    expect(lots[0].remaining_points).toBe(0);
    expect(lots[1].remaining_points).toBe(40);
  });

  it("refund gives back from the refunded entry's own lot first", async () => {
    const accrual = await accrueViaApi(100_000, "REF-LOT-001"); // 50 points
    const accrual2 = await accrueViaApi(100_000, "REF-LOT-002"); // another 50
    expect(accrual.entry).not.toBeNull();
    expect(accrual2.entry).not.toBeNull();

    await request(app.getHttpServer())
      .post("/v1/ops/refunds")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ accrualEntryId: accrual.entry!.id, reason: "Возврат первого чека" })
      .expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const lots = (await client2LotRows(client, accrual.entry!.id)) as {
      source: number;
      other: number;
    }[];
    await client.end();
    // The refunded entry's lot is emptied; the second purchase's lot is intact.
    expect(lots[0].source).toBe(0);
    expect(lots[0].other).toBe(50);
  });

  it("balance always equals the sum of active point lots (invariant)", async () => {
    await accrueViaApi(100_000, "INV-001");
    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 20 })
      .expect(201);
    await ledger.completeRedemption(created.body.id);
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: 5, reason: "Компенсация" })
      .expect(201);

    const report = await ledger.reconciliation(tenantId);
    expect(report.lotsMismatchCount).toBe(0);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const mismatches = (
      await client`
        select a.id from accounts a
        join (select account_id, sum(remaining_points)::int s from point_lots
              where status = 'active' group by account_id) l on l.account_id = a.id
        where a.balance_points <> l.s`
    ) as { id: string }[];
    await client.end();
    expect(mismatches).toHaveLength(0);
  });

  async function cardBalance(): Promise<number | null> {
    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    return card.body.account.balancePoints as number;
  }

  async function client2LotRows(
    client: postgres.Sql,
    sourceEntryId: string,
  ): Promise<{ source: number; other: number }[]> {
    const rows = (await client`
      select
        (select remaining_points from point_lots where source_entry_id = ${sourceEntryId}) as source,
        (select coalesce(sum(remaining_points), 0)::int from point_lots
          where account_id = ${accountId} and source_entry_id <> ${sourceEntryId}) as other`) as {
      source: number;
      other: number;
    }[];
    return rows;
  }

  it("progress endpoint reports tier, live percent and expiring lots", async () => {
    await activateTieredRule();
    await accrueViaApi(300_000, "ПРОГ-001"); // 4% → 120 points, one lot

    const response = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/progress`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);

    // No spend last month → the member is shown the base tier.
    expect(response.body.tier).toMatchObject({ key: "friend", name: "Друг" });
    expect(response.body.cashback).toMatchObject({ percent: 4 });
    expect(response.body.monthSpendMinor).toBe(300_000);
    expect(response.body.expiry).toHaveLength(1);
    expect(response.body.expiry[0].points).toBe(120);
    expect(new Date(response.body.expiry[0].expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  async function activateTieredRule(): Promise<void> {
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Loya tiered",
        ruleType: "tiered_cashback",
        priority: 1,
        parameters: {
          basePercent: 3,
          stepMinor: 300_000,
          stepPercent: 1,
          tiers: [
            { key: "friend", name: "Друг", thresholdMinor: 0 },
            { key: "insider", name: "Свой", thresholdMinor: 1_000_000 },
            { key: "boss", name: "Босс", thresholdMinor: 2_000_000 },
          ],
        },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
  }

  async function accrueViaApi(amountMinor: number, ref: string) {
    const response = await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor, externalRef: ref })
      .expect(201);
    return response.body as { points: number; entry: { id: string } | null };
  }

  /* -------------------------------------------------------------- */
  /* Purchase refunds (РМК «Возврат», Teyca parity)                  */
  /* -------------------------------------------------------------- */

  it("records the basket on the purchase and lists purchases with refund state", async () => {
    const [productA, productB] = await insertCatalogProducts("CAT-A1", "CAT-B1");
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 150_000,
        externalRef: "РМК-001",
        basket: [
          { productId: productA, qty: 2, unitPriceMinor: 50_000 },
          { productId: productB, qty: 1, unitPriceMinor: 50_000 },
        ],
      })
      .expect(201);

    const list = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/purchases`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    const purchase = list.body.items[0];
    expect(purchase.amountMinor).toBe(150_000);
    expect(purchase.accruedPoints).toBe(75);
    expect(purchase.refundablePoints).toBe(75);
    expect(purchase.refundableAmountMinor).toBe(150_000);
    expect(purchase.storeName).toBe("Садовая");
    expect(purchase.basket).toHaveLength(2);
    expect(purchase.basket[0]).toMatchObject({ productId: productA, qty: 2 });
  });

  it("partial refund by amount reverses points proportionally; over-refund is rejected", async () => {
    await accrueViaApi(100_000, "ВОЗВРАТ-001"); // 50 points
    const purchaseId = (await purchaseList()).items[0].id;

    const refund = await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ amountMinor: 40_000, reason: "Частичный возврат товара" })
      .expect(201);
    expect(refund.body.refund.pointsReversed).toBe(20);
    expect(await cardBalance()).toBe(30);

    // Beyond the receipt remainder — rejected with the cap in the message.
    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ amountMinor: 61_000, reason: "Слишком много" })
      .expect(409);

    // The remainder still refunds; the receipt then closes fully.
    const rest = await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ amountMinor: 60_000, reason: "Возврат остатка чека" })
      .expect(201);
    expect(rest.body.refund.pointsReversed).toBe(30);
    expect(await cardBalance()).toBe(0);

    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ amountMinor: 1, reason: "Чек уже закрыт" })
      .expect(409);
  });

  it("product refund computes the amount from basket lines and caps quantities", async () => {
    const [productA, productB] = await insertCatalogProducts("CAT-A2", "CAT-B2");
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 120_000,
        externalRef: "РМК-ПОЗИЦИИ",
        basket: [
          { productId: productA, qty: 3, unitPriceMinor: 20_000 },
          { productId: productB, qty: 1, unitPriceMinor: 60_000 },
        ],
      })
      .expect(201); // 5% → 60 points
    const purchaseId = (await purchaseList()).items[0].id;

    // One unit of A: 200₽ of the 1200₽ sale → 1/6 of 60 points.
    const refund = await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ lines: [{ productId: productA, qty: 1 }], reason: "Возврат одной позиции" })
      .expect(201);
    expect(refund.body.refund.amountMinor).toBe(20_000);
    expect(refund.body.refund.pointsReversed).toBe(10);
    expect(await cardBalance()).toBe(50);

    // More units than bought (3 bought, 1 already returned).
    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ lines: [{ productId: productA, qty: 3 }], reason: "Слишком много позиций" })
      .expect(409);

    // Amount and lines together are ambiguous.
    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${purchaseId}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ amountMinor: 10_000, lines: [{ productId: productA, qty: 1 }], reason: "И то и то" })
      .expect(422);

    // A purchase recorded without a basket refunds by amount only.
    await accrueViaApi(50_000, "БЕЗ-КОРЗИНЫ");
    const plain = (await purchaseList()).items.find(
      (row: { externalRef: string | null }) => row.externalRef === "БЕЗ-КОРЗИНЫ",
    );
    await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${plain!.id}/refund`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ lines: [{ productId: productA, qty: 1 }], reason: "Нет позиций в чеке" })
      .expect(422);
  });

  it("full refund returns the points spent in the same sale and keeps invariants", async () => {
    await accrueViaApi(100_000, "ПРОД-001"); // 50 points
    const redemption = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 20 })
      .expect(201);
    await ledger.completeRedemption(redemption.body.id);
    expect(await cardBalance()).toBe(30);

    // The cashier station completes the sale, linking the redemption to it.
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        externalRef: "ПРОД-002",
        redemptionRequestId: redemption.body.id,
      })
      .expect(201);

    const sale = (await purchaseList()).items.find(
      (row: { externalRef: string | null }) => row.externalRef === "ПРОД-002",
    );
    expect(sale).toBeDefined();
    expect(sale!.spentPoints).toBe(20);

    const refund = await request(app.getHttpServer())
      .post(`/v1/ops/purchases/${sale!.id}/refund`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ amountMinor: 100_000, reason: "Полный возврат чека" })
      .expect(201);
    expect(refund.body.refund.pointsReturned).toBe(20);
    expect(refund.body.refund.pointsReversed).toBe(50);
    // The first (unreturned) purchase keeps its points: +50 −20 +50 +20 −50.
    expect(await cardBalance()).toBe(50);

    // Ledger and point-lot invariants survive the refund chain.
    const report = await ledger.reconciliation(tenantId);
    expect(report.mismatchCount).toBe(0);
    expect(report.lotsMismatchCount).toBe(0);
  });

  it("rejects linking a redemption from another member or an unconfirmed one", async () => {
    await accrueViaApi(100_000, "СВЯЗЬ-001");
    const other = await members.create({ phone: "79005556677" }, tenantId, "import_teyca");
    await bindTelegramIdentity(other.member.id);

    const pending = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);

    // Not confirmed yet — the link must be refused.
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 10_000,
        externalRef: "СВЯЗЬ-002",
        redemptionRequestId: pending.body.id,
      })
      .expect(409);

    // Confirmed, but another member's redemption.
    await ledger.completeRedemption(pending.body.id);
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        memberId: other.member.id,
        storeId,
        amountMinor: 10_000,
        externalRef: "СВЯЗЬ-003",
        redemptionRequestId: pending.body.id,
      })
      .expect(422);
  });

  async function purchaseList(): Promise<{
    items: {
      id: string;
      externalRef: string | null;
      amountMinor: number;
      accruedPoints: number;
      refundablePoints: number;
      refundableAmountMinor: number;
      spentPoints: number;
      basket: { productId: string; qty: number; unitPriceMinor: number }[] | null;
    }[];
    total: number;
  }> {
    const response = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/purchases`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    return response.body;
  }

  async function insertCatalogProducts(...externalIds: string[]): Promise<string[]> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const ids: string[] = [];
    for (const externalId of externalIds) {
      const rows = (await client`
        insert into moysklad_products (tenant_id, external_id, name, data_hash)
        values (${tenantId}, ${externalId}, ${`Товар ${externalId}`}, ${`hash-${externalId}`})
        returning id`) as { id: string }[];
      ids.push(rows[0].id);
    }
    await client.end();
    return ids;
  }
});
