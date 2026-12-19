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
const WEBHOOK_SECRET = "ms-test-secret";
const STORE_UUID = "33333333-3333-7000-8000-333333333333";
const CP_LINKED = "aaaaaaaa-0000-7000-8000-000000000001";
const SALE_ID = "dddddddd-0000-7000-8000-000000000001";

process.env.MOYSKLAD_TOKEN_BUNKER = "ms-token";
delete process.env.MOYSKLAD_TOKEN_PROHOOK;
process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER = WEBHOOK_SECRET;
delete process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK;

const entityStore = new Map<string, unknown>();

function moyskladStub(): (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
  return async (url, init) => {
    if (init?.headers.Authorization !== "Bearer ms-token") {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    const doc = /\/entity\/(retaildemand|demand)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(url);
    if (doc && entityStore.has(`retaildemand/${doc[2]}`)) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(entityStore.get(`retaildemand/${doc[2]}`)),
      };
    }
    return { ok: false, status: 404, text: async () => "not found" };
  };
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

/** Участник со связью; birthDate — today или фиксированная другая дата. */
async function seedMember(
  tenantId: string,
  phone: string,
  birthDate: string,
): Promise<{ memberId: string; accountId: string }> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  const [member] = await client`
    insert into members (tenant_id, phone, source, birth_date, external_refs)
    values (${tenantId}, ${phone}, ${"manual"}, ${birthDate},
            jsonb_build_object('msCounterpartyId', ${CP_LINKED}::text))
    returning id`;
  const [account] = await client`
    insert into accounts (id, member_id, tenant_id, balance_points)
    values (${crypto.randomUUID()}, ${member.id}, ${tenantId}, 0)
    returning id`;
  await client.end();
  return { memberId: member.id, accountId: account.id };
}

function seedSale(saleId: string, amountMinor: number): void {
  // Today at noon: the birthday condition matches the sale's month/day in
  // the network timezone, so the fixture must carry the current date (and
  // noon keeps the calendar date stable across timezone parsing).
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" })
    .format(new Date());
  entityStore.set(`retaildemand/${saleId}`, {
    id: saleId,
    name: "0042",
    moment: `${today} 12:00:00`,
    sum: amountMinor,
    agent: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${CP_LINKED}` } },
    store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${STORE_UUID}` } },
  });
}

describe("Birthday promotion condition (e2e)", () => {
  let app: INestApplication<App>;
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
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    delete process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER;
  });

  beforeEach(async () => {
    await truncateAll();
    entityStore.clear();
    app.get(RateLimitService).reset();

    const tenants = app.get(TenantsService);
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    const employees = app.get(EmployeesService);
    await employees.create({
      login: "b-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    const adminToken = await login(app, "b-admin");

    // Базовое правило 0% + акция «в день рождения» +100 б. начислением.
    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Base 0%", ruleType: "accrual_percent", parameters: { percent: 0 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Главный", address: "ул. Садовая, 4", city: "Саратов", externalId: STORE_UUID })
      .expect(201);
    const promo = await request(app.getHttpServer())
      .post("/v1/promotions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Баллы в день рождения",
        // Явный старт в прошлом: активация без даты ставит startsAt = сейчас,
        // а фикстура чека датирована сегодняшним полуднем.
        startsAt: "2026-12-01T00:00:00Z",
        rules: [{ ruleType: "accrual_fixed", parameters: { points: 100 } }],
        conditions: { birthday: true },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promo.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
  });

  it("a member whose birthday is today gets the birthday points", async () => {
    // Дата рождения = день продажи из moment документа (сегодня в fixture).
    const birth = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" })
      .format(new Date());
    await seedMember(bunkerId, "79000000021", birth);
    seedSale(SALE_ID, 100_000);

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send({
        events: [
          {
            meta: {
              type: "retaildemand",
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${SALE_ID}`,
            },
            action: "CREATE",
          },
        ],
      })
      .expect(200);
    expect(sale.body.details[0]).toContain("accrued");

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select points from ledger_entries where entry_type = 'accrual'`;
    expect(entries).toHaveLength(1);
    expect(Number(entries[0].points)).toBe(100);
    await client.end();
  });

  it("a member without a matching birthday never gets the birthday points", async () => {
    await seedMember(bunkerId, "79000000022", "1990-01-01");
    seedSale("0043", 100_000);

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send({
        events: [
          {
            meta: {
              type: "retaildemand",
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${SALE_ID}`,
            },
            action: "CREATE",
          },
        ],
      })
      .expect(200);
    expect(sale.body.details[0]).toContain("skipped");

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select count(*)::int as n from ledger_entries where entry_type = 'accrual'`;
    expect(Number(entries[0].n)).toBe(0);
    await client.end();
  });
});
