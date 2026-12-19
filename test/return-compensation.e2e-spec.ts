import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { StoresService } from "../src/stores/stores.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const WEBHOOK_SECRET = "ms-test-secret";
const STORE_UUID = "33333333-3333-7000-8000-333333333333";
const CP_LINKED = "aaaaaaaa-0000-7000-8000-000000000011";
const SALE_ID = "dddddddd-0000-7000-8000-000000000021";
const RETURN_FULL = "eeeeeeee-0000-7000-8000-000000000022";
const RETURN_PARTIAL = "eeeeeeee-0000-7000-8000-000000000023";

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
    const doc = /\/entity\/(retaildemand|retailsalesreturn|demand)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(url);
    if (doc) {
      const key = `${doc[1]}/${doc[2]}`;
      if (entityStore.has(key)) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(entityStore.get(key)),
        };
      }
    }
    return { ok: false, status: 404, text: async () => "not found" };
  };
}

function saleDoc(id: string, amountMinor: number): Record<string, unknown> {
  return {
    id,
    name: "0100",
    moment: "2026-12-17 12:00:00",
    sum: amountMinor,
    applicable: true,
    agent: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${CP_LINKED}` } },
    store: { meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${STORE_UUID}` } },
  };
}

function returnDoc(
  id: string,
  baseSaleId: string,
  amountMinor: number,
): Record<string, unknown> {
  return {
    ...saleDoc(id, amountMinor),
    retailDemand: {
      meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${baseSaleId}` },
    },
  };
}

function webhookEvent(entity: string, id: string) {
  return {
    events: [
      {
        meta: {
          type: entity,
          href: `https://api.moysklad.ru/api/remap/1.2/entity/${entity}/${id}`,
        },
        action: "CREATE",
      },
    ],
  };
}

describe("Retail return compensation (e2e)", () => {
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
      .send({ name: "Cashback 10%", ruleType: "accrual_percent", parameters: { percent: 10 } })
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

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [member] = await db`
      insert into members (tenant_id, phone, source, external_refs)
      values (${bunkerId}, ${"79000000031"}, ${"manual"},
              jsonb_build_object('msCounterpartyId', ${CP_LINKED}::text))
      returning id`;
    await db`
      insert into accounts (id, member_id, tenant_id, balance_points)
      values (${crypto.randomUUID()}, ${member.id}, ${bunkerId}, 0)`;
    await db.end();
  });

  it("a full retail return reverses the accrual exactly once", async () => {
    entityStore.set(`retaildemand/${SALE_ID}`, saleDoc(SALE_ID, 100_000));
    entityStore.set(`retailsalesreturn/${RETURN_FULL}`, returnDoc(RETURN_FULL, SALE_ID, 100_000));

    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retaildemand", SALE_ID))
      .expect(200);

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const after = await db`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.phone = ${"79000000031"}`;
    expect(Number(after[0].balance_points)).toBe(100);

    const first = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retailsalesreturn", RETURN_FULL))
      .expect(200);
    expect(first.body.details[0]).toContain("return compensated");

    const afterRefund = await db`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.phone = ${"79000000031"}`;
    expect(Number(afterRefund[0].balance_points)).toBe(0);

    const entries = await db`
      select entry_type, points from ledger_entries order by created_at, entry_type`;
    const types = entries.map((row) => `${row.entry_type}:${row.points}`);
    expect(types).toContain("accrual:100");
    expect(types).toContain("refund:-100");

    // Replay: the same notification again — nothing moves.
    const replay = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retailsalesreturn", RETURN_FULL))
      .expect(200);
    expect(replay.body.details[0]).toContain("skipped");
    const afterReplay = await db`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.phone = ${"79000000031"}`;
    expect(Number(afterReplay[0].balance_points)).toBe(0);
    await db.end();
  });

  it("a partial return sum matches no receipt exactly and stays manual", async () => {
    entityStore.set(`retaildemand/${SALE_ID}`, saleDoc(SALE_ID, 100_000));
    entityStore.set(
      `retailsalesreturn/${RETURN_PARTIAL}`,
      returnDoc(RETURN_PARTIAL, SALE_ID, 50_000),
    );

    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retaildemand", SALE_ID))
      .expect(200);

    const result = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retailsalesreturn", RETURN_PARTIAL))
      .expect(200);
    expect(result.body.details[0]).toContain("skipped");

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const after = await db`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.phone = ${"79000000031"}`;
    expect(Number(after[0].balance_points)).toBe(100);
    const audits = await db`
      select count(*)::int as n from audit_logs where action = ${"return.unhandled"}`;
    expect(Number(audits[0].n)).toBe(1);
    await db.end();
  });

  it("a return with no matching receipt is audited and skipped", async () => {
    // The member exists, but no MoySklad receipt was ever accrued for them.
    entityStore.set(
      `retailsalesreturn/${RETURN_FULL}`,
      returnDoc(RETURN_FULL, "dddddddd-0000-7000-8000-000000000099", 100_000),
    );
    const result = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(webhookEvent("retailsalesreturn", RETURN_FULL))
      .expect(200);
    expect(result.body.details[0]).toContain("skipped");

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const audits = await db`
      select count(*)::int as n from audit_logs where action = ${"return.unhandled"}`;
    expect(Number(audits[0].n)).toBe(1);
    await db.end();
  });

  it("a return seen by BOTH paths compensates exactly once (LoyaltyAPI claim wins)", async () => {
    // A partially cut-over network: the POS finalizes sales and returns
    // through the LoyaltyAPI endpoint while MoySklad still fires the legacy
    // webhooks. Without the cross-path claim the webhook would bind the
    // return to a DIFFERENT old receipt of the same exact sum and reverse
    // points twice.
    process.env.LOYALTY_API_KEY_BUNKER = "bunker-key";
    const LOYALTY_API_KEY = "bunker-key";
    const RETAIL_STORE_UUID = "33333333-3333-7000-8000-333333333339";
    const API_RECEIPT_ID = "dddddddd-0000-7000-8000-000000000031";
    const RETURN_ID = "eeeeeeee-0000-7000-8000-000000000032";
    const loyaltyStoreMeta = {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/retailstore/${RETAIL_STORE_UUID}`,
        id: RETAIL_STORE_UUID,
        type: "retailstore",
        mediaType: "application/json",
      },
    };
    const agentMeta = {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${CP_LINKED}`,
        id: CP_LINKED,
        type: "counterparty",
        mediaType: "application/json",
      },
    };
    try {
      // Two stores: the legacy receipt sits on the warehouse-mapped store,
      // the POS receipt resolves through the retail-store fast path.
      await app.get(StoresService).create(
        { name: "РМК точка", address: "Саратов", city: "Саратов", externalId: RETAIL_STORE_UUID },
        bunkerId,
      );

      // Legacy receipt: 1000 ₽ through the webhook (ms:retaildemand:SALE_ID).
      entityStore.set(`retaildemand/${SALE_ID}`, saleDoc(SALE_ID, 100_000));
      await request(app.getHttpServer())
        .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
        .send(webhookEvent("retaildemand", SALE_ID))
        .expect(200);

      // POS receipt: 1000 ₽ finalized through the LoyaltyAPI endpoint.
      const withToken = (req: request.Test): request.Test =>
        req.set("Lognex-Discount-API-Auth-Token", LOYALTY_API_KEY);
      await withToken(request(app.getHttpServer())
        .post("/v1/ms-loyalty/bunker/retaildemand")
        .send({
          meta: {
            href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${API_RECEIPT_ID}`,
            id: API_RECEIPT_ID,
            type: "retaildemand",
            mediaType: "application/json",
          },
          retailStore: loyaltyStoreMeta,
          agent: agentMeta,
          positions: [],
          cashSum: 1000,
          noCashSum: 0,
          moment: "2026-12-20 12:00:00",
        }))
        .expect(201);

      const db = postgres(process.env.DATABASE_URL!, { max: 1 });
      const balanceAfterSales = await db`
        select balance_points from accounts a join members m on m.id = a.member_id
        where m.phone = ${"79000000031"}`;
      expect(Number(balanceAfterSales[0].balance_points)).toBe(200);

      // The return: the POS calls the LoyaltyAPI endpoint…
      await withToken(request(app.getHttpServer())
        .post("/v1/ms-loyalty/bunker/retailsalesreturn")
        .send({
          meta: {
            href: `https://api.moysklad.ru/api/remap/1.2/entity/retailsalesreturn/${RETURN_ID}`,
            id: RETURN_ID,
            type: "retailsalesreturn",
            mediaType: "application/json",
          },
          demand: {
            meta: {
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${API_RECEIPT_ID}`,
            },
          },
          retailStore: loyaltyStoreMeta,
          agent: agentMeta,
          cashSum: 1000,
          noCashSum: 0,
        }))
        .expect(201);
      const afterApi = await db`
        select balance_points from accounts a join members m on m.id = a.member_id
        where m.phone = ${"79000000031"}`;
      expect(Number(afterApi[0].balance_points)).toBe(100);

      // …and MoySklad also fires the legacy webhook for the same return.
      // The claim must make the webhook skip — even though an unrefunded
      // old receipt of the exact same sum exists.
      const webhook = await request(app.getHttpServer())
        .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
        .send(webhookEvent("retailsalesreturn", RETURN_ID))
        .expect(200);
      expect(webhook.body.details[0]).toContain("skipped");

      // Same-side replay of the endpoint: still compensated exactly once.
      await withToken(request(app.getHttpServer())
        .post("/v1/ms-loyalty/bunker/retailsalesreturn")
        .send({
          meta: {
            href: `https://api.moysklad.ru/api/remap/1.2/entity/retailsalesreturn/${RETURN_ID}`,
            id: RETURN_ID,
            type: "retailsalesreturn",
            mediaType: "application/json",
          },
          demand: {
            meta: {
              href: `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${API_RECEIPT_ID}`,
            },
          },
          retailStore: loyaltyStoreMeta,
          agent: agentMeta,
          cashSum: 1000,
          noCashSum: 0,
        }))
        .expect(201);

      const afterAll = await db`
        select balance_points from accounts a join members m on m.id = a.member_id
        where m.phone = ${"79000000031"}`;
      expect(Number(afterAll[0].balance_points)).toBe(100);

      // Exactly one refund, and it hit the POS receipt — the legacy
      // receipt stays untouched.
      const refunds = await db`
        select p.external_ref, sum(pr.amount_minor)::int as refunded
        from purchase_refunds pr join purchases p on p.id = pr.purchase_id
        group by p.external_ref`;
      expect(refunds).toHaveLength(1);
      expect(refunds[0].external_ref).toBe(`ms:loyaltyapi:${API_RECEIPT_ID}`);
      expect(Number(refunds[0].refunded)).toBe(100_000);
      await db.end();
    } finally {
      delete process.env.LOYALTY_API_KEY_BUNKER;
    }
  });
});

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}
