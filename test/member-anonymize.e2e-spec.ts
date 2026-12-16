import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { and, eq } from "drizzle-orm";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { DB, type Db } from "../src/database/database.module.js";
import {
  accounts,
  ledgerEntries,
  memberIdentities,
  verificationChallenges,
} from "../src/database/schema.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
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

describe("Member anonymization (e2e, ADR 0025)", () => {
  let app: INestApplication<App>;
  let db: Db;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let prohookId: string;
  let bunkerId: string;
  let adminToken: string;
  let marketerToken: string;
  let cashierToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await bootApp(moduleRef);
    db = app.get(DB);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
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

    for (const [login, role] of [
      ["ph-admin", "tenant_admin"],
      ["ph-marketer", "marketer"],
      ["ph-cashier", "cashier"],
    ] as const) {
      await employees.create({
        login,
        password: PASSWORD,
        fullName: `ProHook ${role}`,
        role,
        tenantId: prohookId,
      });
    }
    adminToken = await login(app, "ph-admin");
    marketerToken = await login(app, "ph-marketer");
    cashierToken = await login(app, "ph-cashier");
  });

  /** Telegram-registered member with a bound identity, ledger history and a pending redemption OTP. */
  async function seedMemberWithHistory(): Promise<{
    memberId: string;
    accountId: string;
    challengeId: string;
  }> {
    const result = await members.registerTelegramContact({
      tenantId: prohookId,
      providerUserId: "tg-100",
      username: "old_client",
      phone: "79001234567",
    });
    expect(result.status).toBe("created");
    const memberId = result.memberId;

    // Ledger history the anonymization must preserve (append-only, ADR 0005).
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: 50, reason: "перенос из старой программы" })
      .expect(201);
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: -20, reason: "частичное списание вручную" })
      .expect(201);

    // A pending redemption with a Telegram OTP challenge bound to the identity.
    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    await request(app.getHttpServer())
      .post("/v1/ops/redemptions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 100_000,
        pointsRequested: 10,
      })
      .expect(201);

    const [account] = await db.select().from(accounts).where(eq(accounts.memberId, memberId));
    const [identity] = await db
      .select()
      .from(memberIdentities)
      .where(eq(memberIdentities.memberId, memberId));
    const [challenge] = await db
      .select()
      .from(verificationChallenges)
      .where(eq(verificationChallenges.memberIdentityId, identity.id));
    expect(challenge).toBeTruthy();
    return { memberId, accountId: account.id, challengeId: challenge.id };
  }

  it("anonymize erases personal data and identities, keeps the ledger, is audited and role-gated", async () => {
    const { memberId, accountId, challengeId } = await seedMemberWithHistory();

    // Marketer and cashier must not delete clients.
    await request(app.getHttpServer())
      .delete(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${marketerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(403);

    const deleted = await request(app.getHttpServer())
      .delete(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(deleted.body.member).toMatchObject({
      phone: null,
      lastName: null,
      firstName: null,
      middleName: null,
      birthDate: null,
      status: "blocked",
    });
    expect(deleted.body.member.anonymizedAt).toBeTruthy();
    expect(deleted.body.account.status).toBe("blocked");

    const [memberRow] = await db.select().from(accounts).where(eq(accounts.memberId, memberId));
    expect(memberRow).toBeTruthy();
    const identities = await db
      .select()
      .from(memberIdentities)
      .where(eq(memberIdentities.memberId, memberId));
    expect(identities).toHaveLength(0);
    // The OTP challenge (and its cascaded attempts) is gone with the identity.
    const challenges = await db
      .select()
      .from(verificationChallenges)
      .where(and(eq(verificationChallenges.id, challengeId)));
    expect(challenges).toHaveLength(0);

    // The ledger survives untouched; a blocked member accepts no more point
    // operations, so balance zeroing happens BEFORE the delete.
    await request(app.getHttpServer())
      .post("/v1/ops/adjustments")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ memberId, points: -1, reason: "проверка после удаления" })
      .expect(409);
    const entries = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(entries.body.items.map((i: { points: number }) => i.points)).toEqual([-20, 50]);

    // The anonymized client is unreachable by phone but visible by card.
    const byPhone = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001234567")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(byPhone.body.total).toBe(0);
    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const cardNumber = card.body.member.cardNumber as number;
    expect(cardNumber).not.toBeNull();
    const byCard = await request(app.getHttpServer())
      .get(`/v1/members/search?card=${cardNumber}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(byCard.body.total).toBe(1);
    expect(byCard.body.items[0].anonymizedAt).toBeTruthy();

    // Repeated anonymization is a conflict.
    await request(app.getHttpServer())
      .delete(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(409);

    // The action lands in the audit log with the actor attached.
    const audit = await request(app.getHttpServer())
      .get(`/v1/audit-logs?action=member.anonymized&entityId=${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(audit.body.items).toHaveLength(1);
    expect(audit.body.items[0]).toMatchObject({ action: "member.anonymized" });
    expect(audit.body.items[0].actor.fullName).toBe("ProHook tenant_admin");
  });

  it("a foreign tenant admin cannot anonymize someone else's member", async () => {
    const created = await members.create({ phone: "79007776655" }, prohookId, "import_teyca");
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Bunker Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const bunkerAdmin = await login(app, "bn-admin");
    await request(app.getHttpServer())
      .delete(`/v1/members/${created.member.id}`)
      .set("Authorization", `Bearer ${bunkerAdmin}`)
      .expect(404);
  });

  it("RFM lists an anonymized member with an empty phone, not the string 'null'", async () => {
    const { memberId } = await seedMemberWithHistory();
    await request(app.getHttpServer())
      .delete(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const rfm = await request(app.getHttpServer())
      .get("/v1/admin/rfm/members?segment=new")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const listed = (rfm.body.items as { memberId: string; phone: string }[]).find(
      (row) => row.memberId === memberId,
    );
    expect(listed).toBeTruthy();
    expect(listed!.phone).toBe("");
  });
});
