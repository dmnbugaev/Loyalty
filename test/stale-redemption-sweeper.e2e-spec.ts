import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { SweeperService } from "../src/ledger/sweeper.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

// Bypass ON: redemption is confirmed at creation (points burned instantly).
process.env.OTP_CONFIRMATION_DISABLED = "true";
process.env.MOYSKLAD_TOKEN_PROHOOK = "ms-token";
delete process.env.MOYSKLAD_TOKEN_BUNKER;
process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK = "ms-secret";
delete process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER;

const noMs = async () => ({
  ok: false,
  status: 404,
  text: async () => "not found",
});

describe("Stale confirmed redemption sweeper (e2e)", () => {
  let app: INestApplication<App>;
  let prohookId: string;
  let adminToken: string;
  let storeId: string;

  beforeAll(async () => {
    await truncateAll();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(noMs)
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.OTP_CONFIRMATION_DISABLED;
    delete process.env.MOYSKLAD_TOKEN_PROHOOK;
    delete process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    const tenants = app.get(TenantsService);
    prohookId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    const employees = app.get(EmployeesService);
    await employees.create({
      login: "p-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    const response = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "p-admin", password: PASSWORD });
    adminToken = response.body.accessToken as string;
    const store = await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Тест", address: "ул. 1", city: "Саратов" })
      .expect(201);
    storeId = store.body.id as string;
  });

  async function seedMemberWithBalance(phone: string, points: number): Promise<string> {
    const started = await request(app.getHttpServer())
      .post("/v1/ops/member-registrations")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ phone, storeId })
      .expect(201);
    const confirmed = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${started.body.id as string}/confirm`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ code: "000000" })
      .expect(200);
    const memberId = confirmed.body.memberId as string;
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        memberId,
        points,
        reason: "test balance",
        idempotencyKey: `stale-seed-${phone}`,
      })
      .expect(201);
    return memberId;
  }

  async function createRedemption(memberId: string): Promise<string> {
    const created = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 50000,
        pointsRequested: 100,
      })
      .expect(201);
    return created.body.id as string;
  }

  it("a confirmed redemption with no receipt for over 24 h is auto-cancelled with a refund; a fresh one is untouched", async () => {
    const memberId = await seedMemberWithBalance("79964145143", 1000);
    const staleId = await createRedemption(memberId);
    const freshId = await createRedemption(memberId);

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    // Artificially age the first request past the 24 h window.
    await db`
      update redemption_requests set updated_at = now() - interval '25 hours'
      where id = ${staleId}`;

    // Second confirmed unbound request of the same account makes the
    // receipt-binding ambiguous, but the sweeper must still cancel the
    // stale one (cancellation is per-request).
    await app.get(SweeperService).expireOverdueRedemptions();

    const rows = await db`
      select id, status, cancel_reason from redemption_requests order by created_at`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(staleId)?.status).toBe("cancelled");
    expect(byId.get(staleId)?.cancel_reason).toContain("24");
    expect(byId.get(freshId)?.status).toBe("confirmed");

    const entries = await db`
      select entry_type, points from ledger_entries order by created_at, entry_type`;
    const types = entries.map((row) => `${row.entry_type}:${row.points}`);
    expect(types).toContain("adjustment:100");
    const [balance] = await db`
      select balance_points from accounts where member_id = ${memberId}`;
    // 1000 seeded − 100 (stale burn) + 100 (auto refund) − 100 (fresh burn) = 900.
    expect(Number(balance.balance_points)).toBe(900);
    await db.end();
  });
});
