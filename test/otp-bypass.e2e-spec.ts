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
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

// Temporary OTP kill switch ON for this spec (docs/operations/OTP-CONFIRMATION-BYPASS.md).
process.env.OTP_CONFIRMATION_DISABLED = "true";
process.env.MOYSKLAD_TOKEN_PROHOOK = "ms-token";
process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK = "ms-secret";

/** МойСклад не вызывается в этом сценарии: списание создаётся до продажи. */
function noMoysklad(): () => Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
  return async () => ({ ok: false, status: 404, text: async () => "not found" });
}

describe("OTP bypass (temporary, e2e)", () => {
  let app: INestApplication<App>;
  let prohookId: string;
  let adminToken: string;
  let storeId: string;

  beforeAll(async () => {
    await truncateAll();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(noMoysklad())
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

  /** A member with points, created through the (bypassed) registration flow. */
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
    const memberId = (confirmed.body.memberId ?? confirmed.body.result?.memberId) as string;
    // Balance goes through the adjustments API, not raw SQL: ledger entries
    // and point lots must stay in sync with the account balance.
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        memberId,
        points,
        reason: "test balance",
        idempotencyKey: `otp-bypass-seed-${phone}`,
      })
      .expect(201);
    return memberId;
  }

  it("redemption is confirmed at creation: points burned, no challenge", async () => {
    const memberId = await seedMemberWithBalance("79964145143", 1000);

    const ok = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 50000,
        pointsRequested: 100,
      })
      .expect(201);
    expect(ok.body.status).toBe("confirmed");
    expect(ok.body.channel).toBe("none");

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const challenges = await db`
      select count(*)::int as n from verification_challenges`;
    expect(Number(challenges[0].n)).toBe(0);
    const entries = await db`
      select entry_type, points from ledger_entries order by entry_type`;
    const redemption = entries.find((row) => row.entry_type === "redemption");
    expect(Number(redemption?.points)).toBe(-100);
    const balance = await db`
      select balance_points from accounts where member_id = ${memberId}`;
    expect(Number(balance[0].balance_points)).toBe(900);
    await db.end();
  });

  it("registration confirm accepts any code under the bypass", async () => {
    const started = await request(app.getHttpServer())
      .post("/v1/ops/member-registrations")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        phone: "79964145001",
        lastName: "Тестов",
        firstName: "Тест",
        storeId,
      })
      .expect(201);
    const id = started.body.id as string;

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const challenges = await db`
      select count(*)::int as n from verification_challenges`;
    expect(Number(challenges[0].n)).toBe(0);
    await db.end();

    const confirmed = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${id}/confirm`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ code: "000000" })
      .expect(200);
    // The confirm returns the card itself: { memberId, cardNumber, balancePoints, status, replay }.
    expect(confirmed.body.status).toBe("confirmed");
    expect(confirmed.body.memberId).toBeDefined();
  });
});
