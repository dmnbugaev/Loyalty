import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { TEYCA_FETCH } from "../src/integrations/teyca/teyca.client.js";
import { TeycaSyncService } from "../src/integrations/teyca/teyca-sync.service.js";
import { bootApp, truncateAll } from "./helpers.js";

// Герметичность: пиним тестовый ключ, чтобы реальный .env не мешал.
process.env.TEYCA_API_KEY_PROHOOK = "teyca-test-key";
process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK = "loyalty-test";

const PASSWORD = "SuperSecret1!";
const TOKEN = "t-sync";

interface StubPass {
  user_id: number;
  bonus: number;
  phone: string;
  first_name?: string | null;
  last_name?: string | null;
  birthday?: string | null;
}

/** Изменяемое состояние «Тейки»: страницы списка по offset. */
const stubState: { passes: StubPass[] } = { passes: [] };

function teycaStub(): Parameters<typeof Object>[0] {
  void 0;
  return async (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => {
    if (init?.headers?.Authorization !== "teyca-test-key") {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    if (url.endsWith("/v1/authorization") && (init?.method ?? "GET") === "GET") {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ tokens: [{ identifier: "loyalty-test", token: TOKEN, status: true }] }),
      };
    }
    if (url.includes(`/v1/${TOKEN}/passes`)) {
      const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? 0);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1] ?? 100);
      const rows = stubState.passes.slice(offset, offset + limit);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ meta: { size: stubState.passes.length }, passes: rows }),
      };
    }
    return { ok: true, status: 200, text: async () => "{}" };
  };
}

describe("Teyca mirror sync (e2e)", () => {
  let app: INestApplication<App>;
  let prohookId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TEYCA_FETCH)
      .useValue(teycaStub())
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    const tenants = app.get(TenantsService);
    prohookId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    const employees = app.get(EmployeesService);
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    stubState.passes = [
      {
        user_id: 101,
        bonus: 500,
        phone: "+7 927 111-22-33",
        first_name: "Александра",
        last_name: "Фирстова",
        birthday: "09.03.1999",
      },
      { user_id: 102, bonus: 0, phone: "89271112244" },
    ];
  });

  it("first pass creates members with opening balances", async () => {
    const sync = app.get(TeycaSyncService);
    const report = await sync.syncAll();
    expect(report.passes).toBe(2);
    expect(report.membersCreated).toBe(2);
    expect(report.openingGiven).toBe(1);
    expect(report.errors).toBe(0);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [member] = await client`
      select first_name, birth_date, external_refs from members
      where external_refs->>'teycaUserId' = '101'`;
    expect(member.first_name).toBe("Александра");
    // postgres.js отдаёт DATE как Date — сравниваем календарную часть.
    expect(new Date(member.birth_date).toISOString().slice(0, 10)).toBe("1999-03-09");
    expect((member.external_refs as { teycaBalances: Record<string, number> }).teycaBalances).toEqual({
      "101": 500,
    });
    const [account] = await client`
      select a.balance_points from accounts a
      join members m on m.id = a.member_id
      where m.external_refs->>'teycaUserId' = '101'`;
    expect(account.balance_points).toBe(500);
    await client.end();
  });

  it("later passes mirror balance changes through idempotent adjustments", async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    // Тейка меняет балансы: u1 списала 50, u2 накопила 120, новый u3;
    // u4 — ВТОРАЯ карта того же телефона (300): баллы складываются.
    stubState.passes = [
      { user_id: 101, bonus: 450, phone: "79271112233" },
      { user_id: 102, bonus: 120, phone: "79271112244" },
      { user_id: 103, bonus: 75, phone: "79271112255" },
      { user_id: 201, bonus: 200, phone: "79271112233" },
    ];
    const report = await sync.syncAll();
    expect(report.membersCreated).toBe(1);
    expect(report.adjusted).toBe(3);
    expect(report.errors).toBe(0);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const balances = await client`
      select m.external_refs->>'teycaUserId' as uid, a.balance_points
      from accounts a join members m on m.id = a.member_id
      order by uid`;
    expect(balances).toEqual([
      // Две карты одного телефона: (500 − 50) + 200 = 650.
      { uid: "101", balance_points: 650 },
      { uid: "102", balance_points: 120 },
      { uid: "103", balance_points: 75 },
    ]);
    const entries = await client`
      select idempotency_key, points from ledger_entries
      where entry_type = 'adjustment' order by idempotency_key`;
    expect(entries).toEqual([
      { idempotency_key: "teyca-new:201", points: 200 },
      { idempotency_key: "teyca:101:500-450", points: -50 },
      { idempotency_key: "teyca:102:0-120", points: 120 },
    ]);
    await client.end();

    // Тот же проход ещё раз: всё unchanged, проводки не задваиваются.
    const second = await sync.syncAll();
    expect(second.unchanged).toBe(4);
    expect(second.adjusted).toBe(0);
    expect(second.reconciled).toBe(0);
    const checker = postgres(process.env.DATABASE_URL!, { max: 1 });
    const again = await checker`
      select count(*)::text n from ledger_entries where entry_type = 'adjustment'`;
    expect(again[0].n).toBe("3");
    await checker.end();
  });

  it("manual admin trigger returns the report", async () => {
    const login = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "ph-admin", password: PASSWORD });
    const token = login.body.accessToken as string;
    const response = await request(app.getHttpServer())
      .post("/v1/teyca/sync")
      .set("Authorization", `Bearer ${token}`)
      .send({ maxPasses: 2 })
      .expect(200);
    expect(response.body.passes).toBe(2);
  });
});
