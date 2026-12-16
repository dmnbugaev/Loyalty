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
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const WEBHOOK_SECRET = "ms-test-secret";
const STORE_UUID = "33333333-3333-7000-8000-333333333333";
/** Канонический контрагент участника. */
const CP_PRIMARY = "aaaaaaaa-0000-7000-8000-000000000001";
/** Дубль-контрагент того же человека (другой формат телефона, без флага). */
const CP_DUP = "aaaaaaaa-0000-7000-8000-000000000002";
/** Незнакомый контрагент с другим телефоном. */
const CP_STRANGER = "aaaaaaaa-0000-7000-8000-000000000003";
const SALE_DUP = "bbbbbbbb-0000-7000-8000-000000000001";
const SALE_STRANGER = "bbbbbbbb-0000-7000-8000-000000000002";
const POS_DUP = "cccccccc-0000-7000-8000-000000000001";
const POS_STRANGER = "cccccccc-0000-7000-8000-000000000002";
const STORE_LOYA = "aaaaaaaa-9999-7000-8000-000000009999";
const MEMBER_ID = "aaaaaaaa-1000-7000-8000-000000000001";
const ACCOUNT_ID = "aaaaaaaa-2000-7000-8000-000000000001";

// Герметичность: пиним тестовый токен бункера, prohook намеренно без токена.
process.env.MOYSKLAD_TOKEN_BUNKER = "ms-token";
delete process.env.MOYSKLAD_TOKEN_PROHOOK;
process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER = WEBHOOK_SECRET;
delete process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK;

const PHONE = "79000000021";

interface SaleDoc {
  id: string;
  name: string;
  moment: string;
  sum: number;
  agent: { meta: { href: string } };
  store: { meta: { href: string } };
  positions: { rows: { id: string; quantity: number; price: number; assortment: { meta: { href: string } } }[] };
}

const entityStore = new Map<string, SaleDoc>();

function seedSale(saleId: string, posId: string, agentMsId: string, price: number): void {
  entityStore.set(`retaildemand/${saleId}`, {
    id: saleId,
    name: "0042",
    moment: "2026-12-17 12:00:00",
    sum: price,
    agent: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${agentMsId}` } },
    store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${STORE_UUID}` } },
    positions: {
      rows: [
        {
          id: posId,
          quantity: 1,
          price,
          assortment: {
            meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/product/77777777-7777-7000-8000-777777777777` },
          },
        },
      ],
    },
  });
}

function moyskladStub(): (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
  return async (url, init) => {
    if (init?.headers.Authorization !== "Bearer ms-token") {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    const doc = /\/entity\/(retaildemand|demand)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(url);
    const cp = /\/entity\/counterparty\/([0-9a-f-]{36})\/?/i.exec(url);
    if (cp && init?.method === undefined) {
      // Самолинка: у дубля должен быть телефон участника.
      const known: Record<string, string> = {
        [CP_PRIMARY]: PHONE,
        [CP_DUP]: PHONE,
        [CP_STRANGER]: PHONE,
      };
      const row = known[cp[1]!];
      if (row === undefined) return { ok: false, status: 404, text: async () => "not found" };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: cp[1], name: "Тест", phone: row }),
      };
    }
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

describe("MoySklad duplicate counterparty resolution (e2e, ADR 0026-followup)", () => {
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

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Base 10%", ruleType: "accrual_percent", parameters: { percent: 10 } })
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

    // Участник: каноническая связь с CP_PRIMARY, счёт с балансом 0.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into members (id, tenant_id, phone, source, external_refs)
      values (${MEMBER_ID}, ${bunkerId}, ${PHONE}, ${"manual"},
              jsonb_build_object('msCounterpartyId', ${CP_PRIMARY}::text))`;
    await client`
      insert into accounts (id, member_id, tenant_id, balance_points)
      values (${ACCOUNT_ID}, ${MEMBER_ID}, ${bunkerId}, 0)`;
    await client.end();
  });

  it("a sale on a duplicate counterparty resolves to the member via alias and accrues", async () => {
    seedSale(SALE_DUP, POS_DUP, CP_DUP, 100_000);
    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send({
        events: [
          {
            meta: {
              type: "retaildemand",
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${SALE_DUP}`,
            },
            action: "CREATE",
          },
        ],
      })
      .expect(200);
    expect(sale.body.details[0]).toContain("accrued 10");

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [member] = await client`
      select external_refs::text as refs, updated_at from members where id = ${MEMBER_ID}`;
    const refs = JSON.parse(member.refs);
    // Основная связь не тронута, дубль — в алиасах.
    expect(refs.msCounterpartyId).toBe(CP_PRIMARY);
    expect(refs.msAliasCounterpartyIds).toContain(CP_DUP);
    const entries = await client`
      select points from ledger_entries where idempotency_key = ${`moysklad:retaildemand:${SALE_DUP}`}`;
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(100);
    await client.end();
  });

  it("a sale on an unlinked counterparty whose phone matches the member self-links and accrues", async () => {
    // Контрагент без связи и без флага, но с телефоном участника.
    seedSale(SALE_STRANGER, POS_STRANGER, CP_STRANGER, 100_000);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update members set external_refs = jsonb_build_object('teycaUserId', '1')
      where id = ${MEMBER_ID}`;

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send({
        events: [
          {
            meta: {
              type: "retaildemand",
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${SALE_STRANGER}`,
            },
            action: "CREATE",
          },
        ],
      })
      .expect(200);
    expect(sale.body.details[0]).toContain("accrued 100");

    const [member] = await client`
      select external_refs::text as refs from members where id = ${MEMBER_ID}`;
    const refs = JSON.parse(member.refs);
    expect(refs.msCounterpartyId).toBe(CP_STRANGER);
    const entries = await client`
      select points from ledger_entries where idempotency_key = ${`moysklad:retaildemand:${SALE_STRANGER}`}`;
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(100);
    await client.end();
  });
});
