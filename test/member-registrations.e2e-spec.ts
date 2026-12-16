import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MemberRegistrationsService } from "../src/members/member-registrations.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import {
  VERIFICATION_SENDERS,
  type SendCodeInput,
  type VerificationSender,
} from "../src/verification/senders.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

class CapturingVoiceSender implements VerificationSender {
  readonly channel = "voice" as const;
  static sent: SendCodeInput[] = [];

  async send(input: SendCodeInput): Promise<string | null> {
    CapturingVoiceSender.sent.push(input);
    return "cal-test-voice-1";
  }
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

async function waitForCall(minCount = 1): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    if (CapturingVoiceSender.sent.length >= minCount) {
      return CapturingVoiceSender.sent.at(-1)!.code;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("voice code was not delivered in time");
}

describe("Cashier member registration with voice OTP (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let tenantId: string;
  let storeId: string;
  let adminToken: string;
  let cashierToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VERIFICATION_SENDERS)
      .useValue({
        telegram: {
          channel: "telegram" as const,
          send: async (): Promise<string | null> => {
            throw new Error("not used in this suite");
          },
        },
        max: {
          channel: "max" as const,
          send: async (): Promise<string | null> => {
            throw new Error("not used in this suite");
          },
        },
        voice: new CapturingVoiceSender(),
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
    CapturingVoiceSender.sent = [];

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
    await employees.create({
      login: "ph-cashier-other",
      password: PASSWORD,
      fullName: "Cashier Other",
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

    // Store grants: only the first cashier works this store.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into employee_store_access (employee_id, store_id)
      select id, ${storeId} from employees where login = 'ph-cashier'`;
    await client.end();

    // Active welcome bonus: a cashier-created card gets it like an admin one.
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Приветственные баллы",
        ruleType: "welcome_bonus",
        parameters: { points: 100 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
  });

  function startRegistration(phone = "79001112233", name?: string) {
    return request(app.getHttpServer())
      .post("/v1/ops/member-registrations")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({
        phone,
        storeId,
        ...(name ? { firstName: name } : {}),
      });
  }

  it("full flow: registration places a voice call, the code confirms and the card appears", async () => {
    const started = await startRegistration("79001112233", "Тест")
      .expect(201);
    expect(started.body).toMatchObject({
      status: "pending_verification",
      otp: { channel: "voice", status: "pending" },
    });
    const registrationId = started.body.id as string;

    const code = await waitForCall();
    const call = CapturingVoiceSender.sent.at(-1)!;
    expect(call.phone).toBe("79001112233");
    expect(call.tenantName).toBe("ProHook");
    expect(call.context).toEqual({ kind: "registration" });
    expect(code).toMatch(/^\d{6}$/);

    // The delivery state is visible to the cashier UI.
    const polled = await request(app.getHttpServer())
      .get(`/v1/ops/member-registrations/${registrationId}`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(200);
    expect(polled.body.otp).toMatchObject({ channel: "voice", status: "sent" });
    expect(polled.body.phone).toBe("79001112233");

    // Wrong code counts attempts.
    const wrong = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: code === "000000" ? "111111" : "000000" })
      .expect(409);
    expect(String(wrong.body.message)).toContain("осталось попыток: 4");

    // The right code creates the card with the welcome bonus.
    const confirmed = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(200);
    expect(confirmed.body).toMatchObject({
      status: "confirmed",
      replay: false,
      balancePoints: 100,
    });
    expect(confirmed.body.memberId).toBeTruthy();
    expect(confirmed.body.cardNumber).toBe(1000001);

    // The card is searchable by phone with the cashier_panel source.
    const found = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(found.body.items).toHaveLength(1);
    expect(found.body.items[0]).toMatchObject({
      phone: "79001112233",
      source: "cashier_panel",
      firstName: "Тест",
    });

    // A repeated confirm answers idempotently with the same member.
    const again = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(200);
    expect(again.body).toMatchObject({
      memberId: confirmed.body.memberId,
      replay: true,
    });
  });

  it("an existing card on this phone blocks the registration", async () => {
    const membersService = app.get((await import("../src/members/members.service.js")).MembersService);
    await membersService.create({ phone: "79001112233" }, tenantId, "admin_panel");

    const response = await startRegistration().expect(409);
    expect(String(response.body.message)).toContain("уже существует");
  });

  it("a second active registration for the same phone is rejected", async () => {
    await startRegistration().expect(201);
    const response = await startRegistration().expect(409);
    expect(String(response.body.message)).toContain("активная заявка");
  });

  it("resend places another call and invalidates the previous code", async () => {
    const started = await startRegistration().expect(201);
    const registrationId = started.body.id as string;
    const firstCode = await waitForCall();

    // Cooldown: immediate resend → 409.
    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/resend`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(409);

    // Rewind creation time to bypass cooldown (SQL — test-only).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update verification_challenges set created_at = created_at - interval '1 minute' where registration_request_id = ${registrationId}`;
    await client.end();

    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/resend`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(201);
    const secondCode = await waitForCall(2);
    expect(secondCode).not.toBe(firstCode);

    // The old code is dead, the new one confirms.
    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: firstCode })
      .expect(409);
    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: secondCode })
      .expect(200);
  });

  it("cancel kills the active code; a cancelled registration cannot confirm", async () => {
    const started = await startRegistration().expect(201);
    const registrationId = started.body.id as string;
    await waitForCall();

    const cancelled = await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/cancel`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ reason: "Клиент передумал" })
      .expect(201);
    expect(cancelled.body.status).toBe("cancelled");

    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code: "123456" })
      .expect(409);
  });

  it("an expired registration cannot confirm and the sweeper closes it", async () => {
    const started = await startRegistration().expect(201);
    const registrationId = started.body.id as string;
    const code = await waitForCall();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update member_registrations set expires_at = now() - interval '1 minute' where id = ${registrationId}`;
    await client.end();

    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ code })
      .expect(409);

    await app.get(MemberRegistrationsService).expireOverdue();
    const polled = await request(app.getHttpServer())
      .get(`/v1/ops/member-registrations/${registrationId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(polled.body.status).toBe("expired");
  });

  it("RBAC: a cashier without the store grant and a foreign cashier are rejected", async () => {
    const started = await startRegistration().expect(201);
    const registrationId = started.body.id as string;

    // The other cashier has no store access at all.
    const otherToken = await login(app, "ph-cashier-other");
    await request(app.getHttpServer())
      .post("/v1/ops/member-registrations")
      .set("Authorization", `Bearer ${otherToken}`)
      .send({ phone: "79002223344", storeId })
      .expect(403);
    await request(app.getHttpServer())
      .get(`/v1/ops/member-registrations/${registrationId}`)
      .set("Authorization", `Bearer ${otherToken}`)
      .expect(403);

    // Give the other cashier the same store: still not their registration.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into employee_store_access (employee_id, store_id)
      select id, ${storeId} from employees where login = 'ph-cashier-other'`;
    await client.end();
    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/confirm`)
      .set("Authorization", `Bearer ${otherToken}`)
      .send({ code: "000000" })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/v1/ops/member-registrations/${registrationId}/cancel`)
      .set("Authorization", `Bearer ${otherToken}`)
      .send({})
      .expect(403);
  });
});
