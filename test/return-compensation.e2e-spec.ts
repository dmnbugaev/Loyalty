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

  it("a partial return compensates proportionally when the receipt is unambiguous", async () => {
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
    expect(result.body.details[0]).toContain("return compensated");

    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const after = await db`
      select balance_points from accounts a join members m on m.id = a.member_id
      where m.phone = ${"79000000031"}`;
    // 50% of the receipt returned → half the cashback (50 pts) reversed.
    expect(Number(after[0].balance_points)).toBe(50);
    const audits = await db`
      select details from audit_logs where action = ${"return.compensated"}`;
    expect(JSON.stringify(audits[0].details)).toContain('"pointsReversed":50');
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
});

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}
