import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { signInitData } from "../src/integrations/telegram/initdata.js";
import {
  VERIFICATION_SENDERS,
  type SendCodeInput,
  type VerificationSender,
} from "../src/verification/senders.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const BOT_TOKEN = "7000000001:TEST-token-for-e2e";
const TG_USER_ID = 424242;

class CapturingSender implements VerificationSender {
  readonly channel = "telegram" as const;
  static sent: SendCodeInput[] = [];
  /** When true, send() throws — simulates a broken messenger channel. */
  static failMode = false;

  async send(input: SendCodeInput): Promise<void> {
    if (CapturingSender.failMode) {
      throw new Error("Telegram API is unreachable (test failure mode)");
    }
    CapturingSender.sent.push(input);
  }
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

async function waitForCode(minCount = 1): Promise<string> {
  // Generous budget: the outbox worker ticks every 3s and can lag under a
  // full parallel suite run; exits immediately when delivery is quick.
  for (let i = 0; i < 200; i += 1) {
    if (CapturingSender.sent.length >= minCount) {
      return CapturingSender.sent.at(-1)!.code;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("code was not delivered in time");
}

/** Polls GET /ops/redemptions/:id until the OTP delivery status matches. */
async function waitForOtpStatus(
  app: INestApplication<App>,
  token: string,
  requestId: string,
  expected: "pending" | "sent" | "failed",
  timeoutMs = 25_000,
): Promise<{ channel: string; status: string; sentAt: string | null; lastError: string | null }> {
  for (let i = 0; i < timeoutMs / 100; i += 1) {
    const response = await request(app.getHttpServer())
      .get(`/v1/ops/redemptions/${requestId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    if (response.body.otp?.status === expected) return response.body.otp;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`otp delivery status did not become "${expected}" in time`);
}

describe("OTP verification and identity binding (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let tenantId: string;
  let storeId: string;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VERIFICATION_SENDERS)
      .useValue({
        telegram: new CapturingSender(),
        max: {
          channel: "max" as const,
          send: async () => {
            throw new Error("MAX bot token is not configured (external blocker)");
          },
        },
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
    CapturingSender.sent = [];
    CapturingSender.failMode = false;

    tenantId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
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

    const member = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ phone: "79001112233", firstName: "Тест" })
      .expect(201);
    memberId = member.body.member.id as string;
  });

  function signedInitData(_phone: string, token = BOT_TOKEN): string {
    void _phone;
    return signInitData(
      {
        user: JSON.stringify({ id: TG_USER_ID, first_name: "Пётр", username: "peter" }),
        auth_date: String(Math.floor(Date.now() / 1000)),
      },
      token,
    );
  }

  it("redemption without a bound messenger is rejected", async () => {
    await accrue(100_000);
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(422);
  });

  it("miniapp identity request with forged signature is rejected", async () => {
    await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({
        tenantSlug: "prohook",
        initData: signedInitData("", "wrong-bot-token"),
        phone: "79001112233",
      })
      .expect(401);
  });

  it("binding: request from Mini App → cashier cannot approve → admin approves", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({ tenantSlug: "prohook", initData: signedInitData("x"), phone: "+7 900 111-22-33" })
      .expect(201);
    expect(created.body.status).toBe("pending");
    expect(created.body.pairingCode).toMatch(/^\d{6}$/);

    // Cashier must not be able to bind (that would let them steal OTPs).
    await request(app.getHttpServer())
      .post(`/v1/identity-requests/${created.body.requestId}/approve`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({})
      .expect(403);

    const approved = await request(app.getHttpServer())
      .post(`/v1/identity-requests/${created.body.requestId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ note: "Личность проверена в магазине" })
      .expect(200);
    expect(approved.body.memberId).toBe(memberId);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.identities).toHaveLength(1);
    expect(card.body.identities[0]).toMatchObject({ provider: "telegram" });

    // Repeated request from the same account → already bound.
    const again = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({ tenantSlug: "prohook", initData: signedInitData("x"), phone: "79001112233" })
      .expect(201);
    expect(again.body.status).toBe("already_bound");
  });

  it("approve fails when the member does not exist", async () => {
    const created = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({ tenantSlug: "prohook", initData: signedInitData("x"), phone: "79009998877" })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/v1/identity-requests/${created.body.requestId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({})
      .expect(404);
  });

  it("full OTP flow: code delivered, wrong code counted, right code redeems", async () => {
    await bindViaApi();
    await accrue(100_000); // 50 points

    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 30 })
      .expect(201);
    expect(started.body.channel).toBe("telegram");
    const requestId = started.body.id as string;

    const code = await waitForCode();
    expect(code).toMatch(/^\d{6}$/);
    // Message includes the required pieces (network, points, warning).
    const message = CapturingSender.sent.at(-1)!;
    expect(message.pointsRequested).toBe(30);
    expect(message.tenantName).toBe("ProHook");

    // Delivery state is visible to the cashier UI.
    const status = await waitForOtpStatus(app, cashierToken, requestId, "sent");
    expect(status).toMatchObject({ channel: "telegram", status: "sent", lastError: null });
    expect(status.sentAt).toBeTruthy();

    // Wrong code: 409 + attempts counted, message mentions remaining tries.
    const wrong = await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: "000000" === code ? "111111" : "000000" })
      .expect(409);
    expect(String(wrong.body.message)).toContain("осталось попыток: 4");

    // Right code: confirmed, balance 50 − 30 = 20.
    const confirmed = await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(200);
    expect(confirmed.body).toMatchObject({ status: "confirmed", balanceAfter: 20 });

    // Code reuse after success: request is no longer pending.
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(409);
  });

  it("five wrong attempts exhaust the challenge; valid code no longer accepted", async () => {
    await bindViaApi();
    await accrue(100_000);

    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const requestId = started.body.id as string;
    const code = await waitForCode();

    for (let i = 0; i < 5; i += 1) {
      await request(app.getHttpServer())
        .post(`/v1/ops/redemptions/${requestId}/confirm`)
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({ code: "999999" === code ? "888888" : "999999" })
        .expect(409);
    }
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(409);

    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.account.balancePoints).toBe(50); // untouched
  });

  it("resend is rate-limited and invalidates the previous code", async () => {
    await bindViaApi();
    await accrue(100_000);
    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const requestId = started.body.id as string;
    const firstCode = await waitForCode();

    // Cooldown: immediate resend → 409.
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/resend`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(409);

    // Rewind creation time to bypass cooldown (SQL — test-only).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update verification_challenges set created_at = created_at - interval '1 minute' where redemption_request_id = ${requestId}`;
    await client.end();

    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/resend`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(201);
    const secondCode = await waitForCode(2);
    expect(secondCode).not.toBe(firstCode);

    // Old code is dead.
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: firstCode })
      .expect(409);
    // New code works.
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: secondCode })
      .expect(200);
  });

  it("failed OTP delivery is visible and a retry delivers the code", async () => {
    await bindViaApi();
    await accrue(100_000);

    CapturingSender.failMode = true;
    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const requestId = started.body.id as string;

    // First delivery attempt fails immediately → the cashier sees otp.status "failed".
    const failed = await waitForOtpStatus(app, cashierToken, requestId, "failed", 10_000);
    expect(failed.lastError).toContain("unreachable");
    expect(failed.sentAt).toBeNull();

    // Channel recovers → the outbox retry delivers and the status flips to "sent".
    CapturingSender.failMode = false;
    await waitForOtpStatus(app, cashierToken, requestId, "sent", 40_000);
    const code = await waitForCode();
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(200);
  });

  it("confirm endpoint is rate-limited per IP beyond per-challenge limits", async () => {
    await bindViaApi();
    await accrue(100_000);
    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const requestId = started.body.id as string;
    const code = await waitForCode();

    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(200);

    // Junk confirms are 409 (already confirmed) until the per-IP throttle kicks in at 31st hit.
    const statuses: number[] = [];
    for (let i = 0; i < 35 && !statuses.includes(429); i += 1) {
      const response = await request(app.getHttpServer())
        .post(`/v1/ops/redemptions/${requestId}/confirm`)
        .set("Authorization", `Bearer ${cashierToken}`)
        .send({ code: "000000" });
      statuses.push(response.status);
    }
    expect(statuses).toContain(429);
  });

  it("expired code cannot confirm", async () => {
    await bindViaApi();
    await accrue(100_000);
    const started = await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const requestId = started.body.id as string;
    const code = await waitForCode();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update verification_challenges set expires_at = now() - interval '1 second' where redemption_request_id = ${requestId}`;
    await client.end();

    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(409);
  });

  it("codes are never stored in the clear", async () => {
    await bindViaApi();
    await accrue(100_000);
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 10 })
      .expect(201);
    const code = await waitForCode();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`select code_hash, code_encrypted from verification_challenges`) as {
      code_hash: string;
      code_encrypted: string | null;
    }[];
    await client.end();
    expect(rows).toHaveLength(1);
    expect(rows[0].code_encrypted).not.toContain(code);
    expect(rows[0].code_hash).not.toBe(code);
  });

  async function bindViaApi(): Promise<void> {
    const created = await request(app.getHttpServer())
      .post("/v1/integrations/miniapp/identity-requests")
      .send({ tenantSlug: "prohook", initData: signedInitData("x"), phone: "79001112233" })
      .expect(201);
    if (created.body.status === "pending") {
      await request(app.getHttpServer())
        .post(`/v1/identity-requests/${created.body.requestId}/approve`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({})
        .expect(200);
    }
  }

  async function accrue(amountMinor: number): Promise<void> {
    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor })
      .expect(201);
  }
});
