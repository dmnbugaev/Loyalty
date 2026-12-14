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
const WEBHOOK_SECRET = "wh-test-secret";

/** Entities the stub serves for follow-up pulls; keyed as "type/id". */
const entityStore = new Map<string, Record<string, unknown>>();

/** Webhook subscriptions the stub account holds. */
const webhookStore = new Map<string, { id: string; url: string; entityType: string; action: string }>();
let webhookSeq = 0;

function href(type: string, id: string): string {
  return `https://api.moysklad.ru/api/remap/1.2/entity/${type}/${id}`;
}

function notify(type: string, id: string, action = "CREATE"): Record<string, unknown> {
  return { events: [{ meta: { type, href: href(type, id) }, action }] };
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

describe("MoySklad webhooks (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let bunkerId: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async (
        url: string,
        init?: { method?: string; headers: Record<string, string>; body?: string },
      ) => {
        if (init?.headers.Authorization !== "Bearer ms-webhook-token") {
          return { ok: false, status: 401, text: async () => "unauthorized" };
        }
        // Webhook subscription collection (list URL carries ?limit=…)
        if (/\/entity\/webhook(\?.*)?$/i.test(url) && (init?.method ?? "GET") === "GET") {
          return { ok: true, status: 200, text: async () => JSON.stringify({ rows: [...webhookStore.values()] }) };
        }
        if (/\/entity\/webhook(\?.*)?$/i.test(url) && init?.method === "POST") {
          const payload = JSON.parse(init.body ?? "{}") as {
            url: string;
            entityType: string;
            action: string;
          };
          webhookSeq += 1;
          const row = { id: `00000000-0000-7000-8000-${String(webhookSeq).padStart(12, "0")}`, ...payload };
          webhookStore.set(row.id, row);
          return { ok: true, status: 200, text: async () => JSON.stringify(row) };
        }
        const webhookItem = /\/entity\/webhook\/([0-9a-f-]+)\/?$/i.exec(url);
        if (webhookItem && init?.method === "DELETE") {
          webhookStore.delete(webhookItem[1]);
          return { ok: true, status: 200, text: async () => "" };
        }
        // Entity pulls may carry a query string (productById expands productFolder).
        const match = /\/entity\/([a-z]+)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(url);
        if (match && entityStore.has(`${match[1]}/${match[2]}`)) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify(entityStore.get(`${match[1]}/${match[2]}`)),
          };
        }
        if (match) return { ok: false, status: 404, text: async () => "not found" };
        return { ok: false, status: 404, text: async () => "not found" };
      })
      .compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    delete process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    entityStore.clear();
    webhookStore.clear();

    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-webhook-token";
    process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER = WEBHOOK_SECRET;
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;

    await employees.create({
      login: "b-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: bunkerId,
    });
    adminToken = await login(app, "b-admin");

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Base 5%", ruleType: "accrual_percent", parameters: { percent: 5 } })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);
  });

  it("wrong secret is a 404", async () => {
    await request(app.getHttpServer())
      .post("/v1/webhooks/moysklad/not-the-secret")
      .send(notify("counterparty", "11111111-1111-7000-8000-111111111111"))
      .expect(404);
  });

  it("counterparty in the bonus program becomes a member, once", async () => {
    const cpId = "11111111-1111-7000-8000-111111111111";
    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Смирнов Алексей",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });

    const first = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);
    expect(first.body).toMatchObject({ received: 1, processed: 1, skipped: 0 });

    const duplicate = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);
    expect(duplicate.body).toMatchObject({ processed: 0, skipped: 1 });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`
      select id, phone, external_refs->>'msCounterpartyId' as cp, source
      from members where tenant_id = ${bunkerId}`) as {
      id: string;
      phone: string;
      cp: string;
      source: string;
    }[];
    const balances = (await client`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.tenant_id = ${bunkerId}`) as { balance_points: number }[];
    await client.end();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ phone: "79271002030", cp: cpId, source: "import_moysklad" });
    expect(balances[0].balance_points).toBe(0);
  });

  it("counterparty outside the bonus program is ignored", async () => {
    const cpId = "22222222-2222-7000-8000-222222222222";
    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Прохожий",
      actualMobilePhone: "+7 927 000-00-01",
    });

    const response = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);
    expect(response.body).toMatchObject({ processed: 0, skipped: 1 });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`select count(*)::int as n from members`) as { n: number }[];
    await client.end();
    expect(rows[0].n).toBe(0);
  });

  it("sale notification accrues once, replay never double-accrues", async () => {
    const cpId = "11111111-1111-7000-8000-111111111111";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    const saleId = "44444444-4444-7000-8000-444444444444";

    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Смирнов Алексей",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      name: "0001",
      moment: "2026-11-21 12:00:00",
      sum: 100_000, // 1000 ₽
      agent: { meta: { href: href("counterparty", cpId) } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });

    // Register the member via the counterparty webhook.
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);

    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;
    await client.end();

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(sale.body.details[0]).toContain("accrued 50");

    // The very same notification again: replay, nothing new.
    const replay = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(replay.body).toMatchObject({ processed: 0, skipped: 1 });

    const client2 = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client2`
      select entry_type, points, source from ledger_entries order by created_at`) as {
      entry_type: string;
      points: number;
      source: string;
    }[];
    const balances = (await client2`select balance_points from accounts`) as {
      balance_points: number;
    }[];
    const purchases = (await client2`select external_ref from purchases`) as {
      external_ref: string;
    }[];
    await client2.end();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ entry_type: "accrual", points: 50, source: "system" });
    expect(balances[0].balance_points).toBe(50);
    expect(purchases[0].external_ref).toBe(`ms:retaildemand:${saleId}`);
  });

  it("sale on a member unknown to MoySklad stays a terminal skip", async () => {
    const saleId = "55555555-5555-7000-8000-555555555555";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      sum: 50_000,
      agent: { meta: { href: href("counterparty", "99999999-9999-7000-8000-999999999999") } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });
    // Store mapped; the counterparty 404s in MoySklad — genuinely terminal.
    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;
    await client.end();

    const response = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(response.body).toMatchObject({ processed: 0, skipped: 1, errors: 0 });
  });

  it("sale on an unmapped store is retryable: error now, accrual after the mapping appears", async () => {
    const cpId = "11111111-1111-7000-8000-111111111111";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    const saleId = "99999999-9999-7000-8000-999999999999";

    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Смирнов Алексей",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      moment: "2026-12-01 12:00:00",
      sum: 100_000, // 1000 ₽
      agent: { meta: { href: href("counterparty", cpId) } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });
    // Участник заведён, но склад НЕ замаплен — ретраибельная конфигурация.
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);

    const failed = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(failed.body).toMatchObject({ processed: 0, skipped: 0, errors: 1 });

    // Маппинг появился — повтор того же уведомления начисляет ровно один раз.
    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;

    const retried = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(retried.body.details[0]).toContain("accrued 50");

    const entries = (await client`
      select points from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${saleId}`}`) as { points: number }[];
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(50);
    await client.end();
  });

  it("sale for a member without an account is retryable: error now, accrual after the fix", async () => {
    const cpId = "11111111-1111-7000-8000-111111111111";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    const saleId = "aaaaaaaa-aaaa-7000-8000-aaaaaaaaaaaa";

    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Смирнов Алексей",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      moment: "2026-12-01 12:00:00",
      sum: 100_000,
      agent: { meta: { href: href("counterparty", cpId) } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", cpId))
      .expect(200);
    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;

    // Аккаунт потерян (незавершённый backfill / рассинхрон) — состояние чинится.
    await client`delete from accounts where member_id in (select id from members where tenant_id = ${bunkerId})`;
    const failed = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(failed.body).toMatchObject({ processed: 0, skipped: 0, errors: 1 });

    await client`
      insert into accounts (member_id, tenant_id)
      select id, tenant_id from members where tenant_id = ${bunkerId}`;
    const retried = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(retried.body.details[0]).toContain("accrued 50");

    const entries = (await client`
      select points from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${saleId}`}`) as { points: number }[];
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(50);
    await client.end();
  });

  it("sale arrives before its counterparty — the member syncs inline and accrues", async () => {
    const cpId = "11111111-1111-7000-8000-111111111111";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    const saleId = "77777777-7777-7000-8000-777777777777";

    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Смирнов Алексей",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      name: "0002",
      moment: "2026-12-01 12:00:00",
      sum: 100_000, // 1000 ₽
      agent: { meta: { href: href("counterparty", cpId) } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });

    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;

    // Вебхука контрагента НЕ было — пришла только продажа.
    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(sale.body).toMatchObject({ processed: 1, skipped: 0, errors: 0 });
    expect(sale.body.details[0]).toContain("accrued 50");

    // Участник завёлся inline по пути бонусной программы, проводка одна.
    const rows = (await client`
      select external_refs->>'msCounterpartyId' as cp from members
      where tenant_id = ${bunkerId}`) as { cp: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].cp).toBe(cpId);
    const entries = (await client`
      select points from ledger_entries
      where idempotency_key = ${`moysklad:retaildemand:${saleId}`}`) as { points: number }[];
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(50);
    await client.end();
  });

  it("sale on a counterparty outside the bonus program stays skipped", async () => {
    const cpId = "22222222-2222-7000-8000-222222222222";
    const storeUuid = "33333333-3333-7000-8000-333333333333";
    const saleId = "88888888-8888-7000-8000-888888888888";

    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Прохожий",
      actualMobilePhone: "+7 927 000-00-01",
      // no bonusProgram — не участник программы
    });
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      sum: 50_000,
      agent: { meta: { href: href("counterparty", cpId) } },
      store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${storeUuid}` } },
    });

    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Бункер-1", address: "ул. Лоя, 1", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;

    const response = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("retaildemand", saleId))
      .expect(200);
    expect(response.body).toMatchObject({ processed: 0, skipped: 1, errors: 0 });

    const members = (await client`select count(*)::int as n from members`) as { n: number }[];
    const entries = (await client`select count(*)::int as n from ledger_entries`) as {
      n: number;
    }[];
    expect(members[0].n).toBe(0);
    expect(entries[0].n).toBe(0);
    await client.end();
  });

  it("counterparty conflicting with a different link owner is an error, not a clean skip", async () => {
    const firstCp = "11111111-1111-7000-8000-111111111111";
    const conflictingCp = "22222222-2222-7000-8000-222222222222";
    // Один и тот же телефон у двух контрагентов (дубль в МойСкладе).
    for (const cpId of [firstCp, conflictingCp]) {
      entityStore.set(`counterparty/${cpId}`, {
        id: cpId,
        name: "Смирнов Алексей",
        actualMobilePhone: "+7 927 100-20-30",
        bonusProgram: { meta: { href: "x" } },
      });
    }
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", firstCp))
      .expect(200);

    // Дубль на тот же телефон — конфликт владения: ошибка (ретрай/ручное
    // разрешение), а не терминальный skip с движением курсора.
    const response = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("counterparty", conflictingCp))
      .expect(200);
    expect(response.body).toMatchObject({ processed: 0, skipped: 0, errors: 1 });

    // Связь первого владельца не перезаписана, новых участников нет.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`
      select external_refs->>'msCounterpartyId' as cp from members
      where tenant_id = ${bunkerId}`) as { cp: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].cp).toBe(firstCp);
    await client.end();
  });

  it("product update lands in the catalog snapshot", async () => {
    const productId = "66666666-6666-7000-8000-666666666666";
    entityStore.set(`product/${productId}`, {
      id: productId,
      name: "Жижа Новая",
      article: "JUICE-2",
      minPrice: { value: 40_000 },
      salePrices: [{ value: 45_000 }],
    });

    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify("product", productId, "UPDATE"))
      .expect(200);

    const list = await request(app.getHttpServer())
      .get("/v1/moysklad/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      externalId: productId,
      minPriceMinor: 40_000,
      salePriceMinor: 45_000,
    });
  });

  it("webhook registration is idempotent and lists/removes subscriptions", async () => {
    const register = await request(app.getHttpServer())
      .post("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, baseUrl: "https://loyalty.test/" })
      .expect(201);
    expect(register.body).toMatchObject({ registered: 8, skipped: 0 });
    expect(register.body.webhooks).toHaveLength(8);
    for (const webhook of register.body.webhooks) {
      // The URL carries the network secret and no trailing-slash duplication.
      expect(webhook.url).toBe(`https://loyalty.test/v1/webhooks/moysklad/${WEBHOOK_SECRET}`);
    }

    // Re-registering the same base URL skips everything.
    const rerun = await request(app.getHttpServer())
      .post("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, baseUrl: "https://loyalty.test" })
      .expect(201);
    expect(rerun.body).toMatchObject({ registered: 0, skipped: 8 });

    const list = await request(app.getHttpServer())
      .get("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(list.body.items).toHaveLength(8);

    const target = list.body.items[0].id as string;
    await request(app.getHttpServer())
      .delete(`/v1/moysklad/webhooks/${target}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId })
      .expect(200);
    const afterDelete = await request(app.getHttpServer())
      .get("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(afterDelete.body.items).toHaveLength(7);
  });

  it("Cyrillic domain is registered as punycode", async () => {
    const register = await request(app.getHttpServer())
      .post("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, baseUrl: "https://loyal.бункер-табак.рф" })
      .expect(201);
    expect(register.body.registered).toBe(8);
    for (const webhook of register.body.webhooks) {
      expect(webhook.url).toMatch(/^https:\/\/loyal\.xn----8sbabcv8afu6axg\.xn--p1ai\/v1\/webhooks\/moysklad\//);
    }
  });

  it("webhook registration requires an https baseUrl", async () => {
    await request(app.getHttpServer())
      .post("/v1/moysklad/webhooks")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ tenantId: bunkerId, baseUrl: "http://loyalty.test" })
      .expect(404);
  });
});
