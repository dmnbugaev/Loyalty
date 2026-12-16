import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { MoyskladBalancePushService } from "../src/imports/moysklad-balance-push.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const TOKEN = "Bearer ms-test-token";
const CP_LINKED = "aaaaaaaa-0000-4000-8000-000000000001";
const CP_LINKED_ZERO = "aaaaaaaa-0000-4000-8000-000000000002";
const CP_UNLINKED = "aaaaaaaa-0000-4000-8000-000000000003";

// Герметичность: реальный .env может нести боевые токены — пиним тестовый.
process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
delete process.env.MOYSKLAD_TOKEN_PROHOOK;
// Пуш включаем явно и только для Бункера; в afterAll снимаем, чтобы не
// включить сервис другим спекам этого воркера.
process.env.MOYSKLAD_BALANCE_PUSH_TENANTS = "bunker";
delete process.env.MOYSKLAD_BALANCE_PUSH_INTERVAL_MS;

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

interface CapturedPut {
  /** The counterparty uuid from the row URL. */
  id: string;
  name: string;
}

const captured: CapturedPut[] = [];

function resetCaptured(): void {
  captured.length = 0;
}

/** Учётные имена контрагентов в МойСклад, которые видит GET (name-режим). */
const MS_NAMES: Record<string, string> = {
  [CP_LINKED]: "Смирнов Алексей",
  [CP_LINKED_ZERO]: "Иванова Анна",
  [CP_UNLINKED]: "Петров Пётр",
};

/**
 * Стаб МойСклад: GET контрагента (текущее имя) и PUT имени (name-режим пуша);
 * всё прочее — отказ, чтобы случайно уехавшие запросы были видны.
 */
function moyskladStub(): (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
  return async (url, init) => {
    if (init?.headers.Authorization !== TOKEN) {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    if (init?.method === "PUT" && url.includes("/entity/counterparty/") && init.body) {
      const match = /entity\/counterparty\/([0-9a-f-]{36})$/.exec(url);
      if (!match) return { ok: false, status: 400, text: async () => "bad url" };
      const body = JSON.parse(init.body) as { name: string };
      captured.push({ id: match[1]!, name: body.name });
      MS_NAMES[match[1]!] = body.name;
      return { ok: true, status: 200, text: async () => "{}" };
    }
    if (init?.method === undefined && url.includes("/entity/counterparty/")) {
      const match = /entity\/counterparty\/([0-9a-f-]{36})$/.exec(url);
      const name = match ? MS_NAMES[match[1]!] : undefined;
      if (name === undefined) return { ok: false, status: 404, text: async () => "not found" };
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: match![1], name }) };
    }
    return { ok: false, status: 503, text: async () => "unexpected call" };
  };
}

async function clearMarks(): Promise<void> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  await client`delete from system_settings where key like 'moysklad_balance_push:%'`;
  await client.end();
}

/** member: linked → контрагент с балансом, zero → контрагент с нулём, unlinked → без связи. */
async function seedMember(
  tenantId: string,
  phone: string,
  msCounterpartyId: string | null,
): Promise<{ memberId: string; accountId: string }> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  // Объект, а не строка: строковый параметр с ::jsonb postgres.js
  // двойно-кодирует в jsonb-скаляр-строку (ловушка tenants.settings).
  // Объект сериализуется в JSON-текст и ::jsonb делает его объектом.
  const refs = (msCounterpartyId ? { msCounterpartyId } : {}) as unknown as string;
  const [member] = await client`
    insert into members (tenant_id, phone, source, external_refs)
    values (${tenantId}, ${phone}, 'import_moysklad', ${refs}::jsonb)
    returning id`;
  const [account] = await client`
    insert into accounts (member_id, tenant_id, balance_points)
    values (${member.id}, ${tenantId}, 0)
    returning id`;
  await client.end();
  return { memberId: member.id, accountId: account.id };
}

async function seedEntry(
  tenantId: string,
  accountId: string,
  points: number,
  balanceBefore: number,
  ageMinutes: number,
  key: string,
): Promise<void> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  await client`
    insert into ledger_entries
      (account_id, tenant_id, entry_type, points, balance_before, balance_after, source, idempotency_key, created_at)
    values (
      ${accountId}, ${tenantId}, ${points > 0 ? "accrual" : "redemption"}, ${points},
      ${balanceBefore}, ${balanceBefore + points}, 'import', ${key},
      now() - (${ageMinutes} * interval '1 minute')
    )`;
  await client`update accounts set balance_points = ${balanceBefore + points} where id = ${accountId}`;
  await client.end();
}

describe("MoySklad balance push (e2e, ADR 0026)", () => {
  let app: INestApplication<App>;
  let bunkerId: string;
  let adminToken: string;
  let linked: { memberId: string; accountId: string };
  let _zero: { memberId: string; accountId: string };
  let _unlinked: { memberId: string; accountId: string };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(moyskladStub())
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.MOYSKLAD_BALANCE_PUSH_TENANTS;
  });

  beforeEach(async () => {
    await truncateAll();
    await clearMarks();
    resetCaptured();
    app.get(RateLimitService).reset();

    const tenants = app.get(TenantsService);
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    const employees = app.get(EmployeesService);
    await employees.create({
      login: "bn-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    adminToken = await login(app, "bn-admin");

    linked = await seedMember(bunkerId, "79270000001", CP_LINKED);
    _zero = await seedMember(bunkerId, "79270000002", CP_LINKED_ZERO);
    _unlinked = await seedMember(bunkerId, "79270000003", null);
    await seedEntry(bunkerId, linked.accountId, 100, 0, 120, "bp-e2e-linked-100");
    // zero: связан, но баланс 0 — в initial-проход не попадает.
  });

  it("initial run pushes every linked member with a positive balance and stores the mark", async () => {
    const push = app.get(MoyskladBalancePushService);
    const report = await push.pushOnce();

    expect(report.tenants).toHaveLength(1);
    const entry = report.tenants[0]!;
    expect(entry.slug).toBe("bunker");
    expect(entry.mode).toBe("initial");
    expect(entry.pushed).toBe(1);
    expect(entry.mark).not.toBeNull();

    expect(captured).toHaveLength(1);
    expect(captured[0]!.id).toBe(CP_LINKED);
    expect(captured[0]!.name).toBe("Смирнов Алексей · 100 б.");

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [mark] = await client`
      select value from system_settings where key = 'moysklad_balance_push:bunker'`;
    await client.end();
    expect((mark!.value as { since: string }).since).toBeTruthy();
  });

  it("delta run without new ledger activity pushes nothing", async () => {
    const push = app.get(MoyskladBalancePushService);
    await push.pushOnce();
    resetCaptured();

    const report = await push.pushOnce();
    expect(report.tenants[0]!.mode).toBe("delta");
    expect(report.tenants[0]!.pushed).toBe(0);
    expect(captured).toHaveLength(0);
  });

  it("a member who spent points down to zero gets the zero pushed", async () => {
    const push = app.get(MoyskladBalancePushService);
    await push.pushOnce();
    resetCaptured();

    // Списание в ноль ПОСЛЕ водяного знака (ageMinutes=0: created_at = now,
    // строго позже mark первого прохода) — следующий проход должен показать
    // кассе МойСклад ноль, а не устаревшую сотню.
    await seedEntry(bunkerId, linked.accountId, -100, 100, 0, "bp-e2e-redeem-100");

    const report = await push.pushOnce();
    expect(report.tenants[0]!.pushed).toBe(1);
    expect(captured[0]!.id).toBe(CP_LINKED);
    // Суффикс снят, имя вернулось к учётному — ноль суффикс не носит.
    expect(captured[0]!.name).toBe("Смирнов Алексей");
  });

  it("manual endpoint runs the push for the tenant and is closed to cashiers", async () => {
    await request(app.getHttpServer())
      .post("/v1/moysklad/balances/push")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200)
      .then((response) => {
        expect(response.body.tenants[0].slug).toBe("bunker");
        expect(response.body.tenants[0].mode).toBe("initial");
      });

    const employees = app.get(EmployeesService);
    await employees.create({
      login: "bn-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId: bunkerId,
    });
    const cashierToken = await login(app, "bn-cashier");
    await request(app.getHttpServer())
      .post("/v1/moysklad/balances/push")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get("/v1/moysklad/balances/push")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200)
      .then((response) => {
        expect(response.body.enabled).toBe(true);
        expect(response.body.tenants).toEqual(["bunker"]);
        expect(response.body.lastReport).not.toBeNull();
      });
  });

  it("unlinked members are never pushed", async () => {
    await clearMarks();
    resetCaptured();
    const push = app.get(MoyskladBalancePushService);
    const report = await push.pushOnce();
    expect(report.tenants[0]!.mode).toBe("initial");
    const allIds = captured.map((put) => put.id);
    expect(allIds).not.toContain(CP_UNLINKED);
    expect(allIds).not.toContain(CP_LINKED_ZERO);
    expect(allIds).toContain(CP_LINKED);
  });
});
