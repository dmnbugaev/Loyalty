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
import { MoyskladPollerService } from "../src/imports/moysklad-poller.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const TOKEN = "Bearer ms-test-token";
const STORE_UUID = "11111111-1111-1111-1111-111111111111";
const CP_UUID = "22222222-2222-2222-2222-222222222222";
const SALE_UUID = "33333333-3333-3333-3333-333333333333";
const SALE_SUM = 200_000; // 2000 ₽
const UPDATED = "2026-11-29 12:00:00";

// Герметичность: реальный .env может нести боевой токен — пиним тестовый.
process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
delete process.env.MOYSKLAD_TOKEN_PROHOOK;

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

/**
 * Мок MoySklad JSON API: списки по updatedFrom возвращают по одной строке —
 * контрагента из бонусной программы и розничную продажу на него.
 */
function moyskladStub(): (url: string, init?: { headers: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}> {
  return async (url, init) => {
    if (init?.headers.Authorization !== TOKEN) {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    if (url.includes("/entity/counterparty?")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            rows: [
              {
                id: CP_UUID,
                updated: UPDATED,
                name: "Смирнов Алексей",
                actualMobilePhone: "+7 927 100-20-30",
                bonusPoints: 0,
                bonusProgram: { meta: { href: "x" } },
              },
            ],
          }),
      };
    }
    if (url.includes("/entity/retaildemand?")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            rows: [
              {
                id: SALE_UUID,
                updated: UPDATED,
                moment: "2026-11-29 12:00:00",
                sum: SALE_SUM,
                store: { meta: { href: `https://api.moysklad.ru/entity/store/${STORE_UUID}` } },
                agent: {
                  meta: { href: `https://api.moysklad.ru/entity/counterparty/${CP_UUID}` },
                },
              },
            ],
          }),
      };
    }
    if (url.includes("/entity/demand?")) {
      // Оптовый отпуск в этом сценарии пуст — продажа существует только как retaildemand.
      return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [] }) };
  };
}

describe("MoySklad poller (e2e)", () => {
  let app: INestApplication<App>;
  let adminToken: string;
  let bunkerId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(moyskladStub())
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

    // Магазин, замапленный на склад МойСклад. Участника НЕ создаём руками —
    // poller должен сам завести его из контрагента бонусной программы.
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Главный", address: "ул. Садовая, 4", city: "Саратов", externalId: STORE_UUID })
      .expect(201);

    // Активное правило начисления 5%.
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
  });

  it("poll accrues the sale once and registers the bonus-program counterparty", async () => {
    const poller = app.get(MoyskladPollerService);
    const report = await poller.pollOnce();

    const bunker = report.tenants.find((t) => t.slug === "bunker");
    expect(bunker).toBeDefined();
    expect(bunker!.sales.processed).toBe(1);
    expect(bunker!.counterparties.processed).toBe(1);

    // Продажа 2000 ₽ при 5% → 100 баллов, ровно одна проводка.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select idempotency_key, points from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${SALE_UUID}`}`;
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(100);

    const members = await client`
      select id from members where external_refs->>'msCounterpartyId' = ${CP_UUID}`;
    expect(members).toHaveLength(1);
    await client.end();

    // Повторный проход по тому же окну: те же строки — replay (skipped), новых нет.
    const second = await poller.pollOnce();
    const secondBunker = second.tenants.find((t) => t.slug === "bunker")!;
    expect(secondBunker.sales.processed).toBe(0);
    expect(secondBunker.sales.skipped).toBe(1);
    expect(secondBunker.counterparties.processed).toBe(0);
    const checker = postgres(process.env.DATABASE_URL!, { max: 1 });
    const again = await checker`
      select count(*)::text n from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${SALE_UUID}`}`;
    expect(again[0].n).toBe("1");
    await checker.end();
  });

  it("manual admin trigger answers with a report", async () => {
    const response = await request(app.getHttpServer())
      .post("/v1/moysklad/poll")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(201);
    expect(response.body.tenants).toEqual(
      expect.arrayContaining([expect.objectContaining({ slug: "bunker" })]),
    );
  });

  it("MOYSKLAD_POLL_TENANTS skips other networks (rollback switch, ADR 0013)", async () => {
    // ProHook без токена МойСклад валит обычный проход целиком; с фильтром
    // «только bunker» он даже не опрашивается — ровно поведение отката,
    // когда начисления ПроХука возвращает Тейка.
    await app.get(TenantsService).create({ slug: "prohook", name: "ProHook" });
    process.env.MOYSKLAD_POLL_TENANTS = "bunker";
    try {
      const report = await app.get(MoyskladPollerService).pollOnce();
      expect(report.tenants.map((t) => t.slug)).toEqual(["bunker"]);
      expect(report.tenants[0].sales.processed).toBe(1);
    } finally {
      delete process.env.MOYSKLAD_POLL_TENANTS;
    }

    // Без фильтра проход по ProHook без токена падает — фильтр реально отсекал.
    await expect(app.get(MoyskladPollerService).pollOnce()).rejects.toThrow();
  });
});
