import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { Workbook } from "exceljs";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

/** Counterparty rows the MoySklad stub serves; reset per test. */
let moyskladRows: Record<string, unknown>[] = [];

/** Entities the stub serves for webhook follow-up pulls; keyed "type/id". */
const entityStore = new Map<string, Record<string, unknown>>();
/** When non-empty, consecutive counterparty pulls get the next phone (race simulation). */
let counterpartyPhoneSequence: string[] = [];
/** When non-empty, consecutive counterparty-list pulls get the next row set (race simulation). */
let moyskladRowsSequence: Record<string, unknown>[][] = [];

const DEFAULT_MOYSKLAD_ROWS: Record<string, unknown>[] = [
  {
    id: "ms-cp-1",
    name: "Смирнов Алексей",
    actualMobilePhone: "+7 927 100-20-30",
    bonusPoints: 320,
    bonusProgram: { meta: { href: "x" } },
  },
  {
    id: "ms-cp-2",
    name: "Козлова Дарья",
    phone: "89271002040",
    bonusPoints: 0,
  },
];

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

/** Builds a Teyca-like clients export in memory. */
async function buildTeycaXlsx(rows: Record<string, unknown>[]): Promise<Buffer> {
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Клиенты");
  sheet.columns = [
    { header: "Телефон", key: "phone" },
    { header: "Фамилия", key: "last" },
    { header: "Имя", key: "first" },
    { header: "Баллы", key: "bonus" },
    { header: "user_id", key: "uid" },
  ];
  for (const row of rows) sheet.addRow(row);
  const data = await workbook.xlsx.writeBuffer();
  return Buffer.from(data);
}

describe("Migration import (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let prohookId: string;
  let bunkerId: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async (url: string, init?: { headers: Record<string, string> }) => {
        void url;
        if (init?.headers.Authorization !== "Bearer ms-test-token") {
          return { ok: false, status: 401, text: async () => "unauthorized" };
        }
        // Webhook follow-up pulls: /entity/<type>/<id>
        const entityMatch = /\/entity\/([a-z]+)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(url);
        if (entityMatch) {
          const entity = entityStore.get(`${entityMatch[1]}/${entityMatch[2]}`);
          if (!entity) return { ok: false, status: 404, text: async () => "not found" };
          if (entityMatch[1] === "counterparty" && counterpartyPhoneSequence.length > 0) {
            const phone =
              counterpartyPhoneSequence.length > 1
                ? (counterpartyPhoneSequence.shift() as string)
                : counterpartyPhoneSequence[0];
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({ ...entity, actualMobilePhone: phone }),
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify(entity) };
        }
        const rows =
          moyskladRowsSequence.length > 0
            ? moyskladRowsSequence.length > 1
              ? (moyskladRowsSequence.shift() as Record<string, unknown>[])
              : moyskladRowsSequence[0]
            : moyskladRows;
        return { ok: true, status: 200, text: async () => JSON.stringify({ rows }) };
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
    moyskladRows = [...DEFAULT_MOYSKLAD_ROWS];
    moyskladRowsSequence = [];
    entityStore.clear();
    counterpartyPhoneSequence = [];
    prohookId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    bunkerId = (await tenants.create({ slug: "bunker", name: "Бункер" })).id;
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId: prohookId,
    });
    adminToken = await login(app, "ph-admin");
  });

  it("teyca dry-run reports the plan without touching the database", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", last: "Иванов", first: "Иван", bonus: "150", uid: "t-1" },
      { phone: "89005556677", last: "Петров", first: "Пётр", bonus: 40 },
      { phone: "мусор", last: "Битая", first: "Строка", bonus: 5 },
    ]);
    const report = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=true`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx", contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
      .expect(201);

    expect(report.body.dryRun).toBe(true);
    expect(report.body.stats).toMatchObject({ total: 3, imported: 2, errors: 1 });
    expect(report.body.stats.openingPoints).toBe(190);
    expect(report.body.stats.sourceBalanceSum).toBe(195);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const membersCount = (await client`select count(*)::int as n from members`) as { n: number }[];
    await client.end();
    expect(membersCount[0].n).toBe(0); // nothing applied
  });

  it("teyca commit creates members with opening balances; re-run is a no-op", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", last: "Иванов", first: "Иван", bonus: "150", uid: "t-1" },
      { phone: "89005556677", bonus: 40 },
    ]);
    const committed = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx" })
      .expect(201);
    expect(committed.body.stats).toMatchObject({ total: 2, imported: 2, skipped: 0 });

    // Balances applied as import_opening entries.
    const card = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    const memberId = card.body.items[0].id as string;
    const memberCard = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(memberCard.body.account.balancePoints).toBe(150);
    expect(memberCard.body.member.source).toBe("import_teyca");

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.items[0].entryType).toBe("import_opening");
    expect(history.body.items[0].reason).toContain("teyca.xlsx");

    // Re-running the same file: everything skipped, balances untouched.
    const rerun = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "teyca.xlsx" })
      .expect(201);
    expect(rerun.body.stats).toMatchObject({ total: 2, imported: 0, skipped: 2 });

    const after = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(after.body.account.balancePoints).toBe(150);

    // Batch reconciliation matches the plan.
    const reconciliation = await request(app.getHttpServer())
      .get(`/v1/imports/${committed.body.batchId}/reconciliation`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(reconciliation.body).toMatchObject({ openingEntries: 2, openingPointsSum: 190 });
  });

  it("teyca commit sums duplicate cards and a rerun does not double their opening", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", bonus: 100, uid: "t-1" },
      { phone: "89001112233", bonus: 50, uid: "t-2" },
    ]);
    const committed = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "duplicate-cards.xlsx" })
      .expect(201);
    expect(committed.body.stats).toMatchObject({
      total: 1,
      imported: 1,
      openingPoints: 150,
      mergedRows: 1,
    });

    const card = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.items).toHaveLength(1);
    const memberId = card.body.items[0].id as string;
    const memberCard = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(memberCard.body.account.balancePoints).toBe(150);
    expect(memberCard.body.member.externalRefs.teycaUserIds).toEqual(["t-1", "t-2"]);

    const rerun = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "duplicate-cards.xlsx" })
      .expect(201);
    expect(rerun.body.stats).toMatchObject({ total: 1, imported: 0, skipped: 1, openingPoints: 0 });

    const history = await request(app.getHttpServer())
      .get(`/v1/ops/accounts/${memberId}/entries`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.total).toBe(1);
    expect(history.body.items[0]).toMatchObject({ entryType: "import_opening", points: 150 });
  });

  it("teyca import rejects a duplicate-phone group with any corrupt balance", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", bonus: 100, uid: "t-1" },
      { phone: "89001112233", bonus: "нет данных", uid: "t-2" },
      { phone: "79005556677", bonus: 10, uid: "t-3" },
    ]);
    const report = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "corrupt-balance.xlsx" })
      .expect(201);
    expect(report.body.stats).toMatchObject({ total: 2, imported: 1, errors: 1, openingPoints: 10 });

    const rejected = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(rejected.body.items).toHaveLength(0);
    const imported = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79005556677")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(imported.body.items).toHaveLength(1);
  });

  it("teyca commit sums duplicate cards of one phone into a single opening entry", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "+7 900 111-22-33", last: "Иванов", bonus: 100, uid: "card-1" },
      { phone: "89001112233", last: "Иванов", bonus: 50, uid: "card-2" },
    ]);
    const committed = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "dup.xlsx" })
      .expect(201);
    expect(committed.body.stats).toMatchObject({
      total: 1,
      imported: 1,
      errors: 0,
      openingPoints: 150,
      mergedRows: 1,
    });

    const card = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(card.body.items).toHaveLength(1);
    const memberId = card.body.items[0].id as string;
    const memberCard = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(memberCard.body.account.balancePoints).toBe(150);

    // Re-running the same file: the aggregated client is skipped, no double opening.
    const rerun = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "dup.xlsx" })
      .expect(201);
    expect(rerun.body.stats).toMatchObject({ imported: 0, skipped: 1, openingPoints: 0 });
    const after = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(after.body.account.balancePoints).toBe(150);
  });

  it("file without a balance column is rejected with a clear message", async () => {
    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("x");
    sheet.columns = [
      { header: "Телефон", key: "phone" },
      { header: "Имя", key: "first" },
    ];
    sheet.addRow({ phone: "79001112233", first: "Иван" });
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
    const response = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "nobalance.xlsx" })
      .expect(422);
    expect(String(response.body.message)).toContain("баланс");
  });

  it("invalid balance cells become explicit errors, never silent zeros", async () => {
    const xlsx = await buildTeycaXlsx([
      { phone: "79001112233", last: "Битая", bonus: "нет данных", uid: "t-1" },
      { phone: "79005556677", last: "Хорошая", bonus: 25, uid: "t-2" },
    ]);
    const report = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}&dryRun=false`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "bad-balance.xlsx" })
      .expect(201);
    expect(report.body.stats).toMatchObject({ total: 2, imported: 1, errors: 1 });
    expect(report.body.stats.errorSamples[0]).toContain("баланс");

    // Only the valid row is imported; the corrupt one creates no member.
    const ok = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79005556677")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(ok.body.items).toHaveLength(1);
    const bad = await request(app.getHttpServer())
      .get("/v1/members/search?phone=79001112233")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(200);
    expect(bad.body.items).toHaveLength(0);
  });

  it("moysklad import flags duplicate phones with distinct counterparty ids for manual dedup", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    moyskladRows = [
      {
        id: "ms-dup-1",
        name: "Смирнов Алексей",
        actualMobilePhone: "+7 927 100-20-30",
        bonusPoints: 100,
        bonusProgram: { meta: { href: "x" } },
      },
      {
        id: "ms-dup-2",
        name: "Смирнов Алексей В",
        phone: "89271002030",
        bonusPoints: 50,
        bonusProgram: { meta: { href: "x" } },
      },
    ];
    try {
      const report = await request(app.getHttpServer())
        .post("/v1/imports/moysklad")
        .set("Authorization", `Bearer ${await loginSuper()}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(200);
      // The whole duplicate group is an explicit error: no partial balances,
      // no lost counterparty aliases.
      expect(report.body.stats).toMatchObject({ total: 1, imported: 0, errors: 1 });
      expect(report.body.stats.errorSamples[0]).toContain("MoySklad");
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
    }

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const membersCount = (await client`
      select count(*)::int as n from members where tenant_id = ${bunkerId}`) as { n: number }[];
    await client.end();
    expect(membersCount[0].n).toBe(0);
  });

  it("concurrent intakes of one counterparty with different phones never create two owners", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER = "wh-imports-test";
    const cpId = "33333333-3333-7000-8000-333333333333";
    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: "Гонкин Гонка",
      actualMobilePhone: "+7 927 100-20-30",
      bonusProgram: { meta: { href: "x" } },
    });
    // Two concurrent webhook intakes of the SAME counterparty each see a
    // different phone on it — the tenant+phone unique index cannot prevent a
    // duplicate; the advisory lock must serialize them.
    counterpartyPhoneSequence = ["+7 927 100-20-30", "89279998877"];
    const notify = {
      events: [
        {
          meta: {
            type: "counterparty",
            href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${cpId}`,
          },
          action: "CREATE",
        },
      ],
    };
    try {
      const [a, b] = await Promise.all([
        request(app.getHttpServer()).post("/v1/webhooks/moysklad/wh-imports-test").send(notify),
        request(app.getHttpServer()).post("/v1/webhooks/moysklad/wh-imports-test").send(notify),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
      delete process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER;
    }

    // The invariant that must hold under any interleaving: one owner.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const owners = (await client`
      select count(*)::int as n from members
      where tenant_id = ${bunkerId} and external_refs->>'msCounterpartyId' = ${cpId}`) as {
      n: number;
    }[];
    await client.end();
    expect(owners[0].n).toBe(1);
  });

  it("moysklad batch rejects a counterparty already linked to a different-phone member", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    try {
      // First batch creates the owner of the counterparty.
      moyskladRows = [
        {
          id: "ms-owned",
          name: "Владелец Счастливый",
          actualMobilePhone: "+7 927 100-20-30",
          bonusPoints: 0,
          bonusProgram: { meta: { href: "x" } },
        },
      ];
      await request(app.getHttpServer())
        .post("/v1/imports/moysklad")
        .set("Authorization", `Bearer ${await loginSuper()}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(200);

      // Second batch: the SAME counterparty id with a DIFFERENT phone —
      // an explicit conflict, never a second owner or an opening entry.
      moyskladRows = [
        {
          id: "ms-owned",
          name: "Другой Телефон",
          actualMobilePhone: "+7 900 555-66-77",
          bonusPoints: 50,
          bonusProgram: { meta: { href: "x" } },
        },
      ];
      const report = await request(app.getHttpServer())
        .post("/v1/imports/moysklad")
        .set("Authorization", `Bearer ${await loginSuper()}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(200);
      expect(report.body.stats).toMatchObject({
        total: 1,
        imported: 0,
        errors: 1,
        openingPoints: 0,
      });
      expect(report.body.stats.errorSamples[0]).toContain("ms-owned");
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
    }

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const owners = (await client`
      select count(*)::int as n from members
      where tenant_id = ${bunkerId} and external_refs->>'msCounterpartyId' = 'ms-owned'`) as {
      n: number;
    }[];
    await client.end();
    expect(owners[0].n).toBe(1);
  });

  it("concurrent moysklad batches with one counterparty id never create two owners", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    // Two concurrent batch imports see the SAME counterparty with DIFFERENT
    // phones — the advisory lock must serialize them into one owner.
    moyskladRowsSequence = [
      [
        {
          id: "ms-race",
          name: "Первый Телефон",
          actualMobilePhone: "+7 927 100-20-30",
          bonusPoints: 10,
          bonusProgram: { meta: { href: "x" } },
        },
      ],
      [
        {
          id: "ms-race",
          name: "Второй Телефон",
          phone: "89279998877",
          bonusPoints: 20,
          bonusProgram: { meta: { href: "x" } },
        },
      ],
    ];
    try {
      const token = await loginSuper();
      const [a, b] = await Promise.all([
        request(app.getHttpServer())
          .post("/v1/imports/moysklad")
          .set("Authorization", `Bearer ${token}`)
          .send({ tenantId: bunkerId, dryRun: false }),
        request(app.getHttpServer())
          .post("/v1/imports/moysklad")
          .set("Authorization", `Bearer ${token}`)
          .send({ tenantId: bunkerId, dryRun: false }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      // One batch imported; the other reported an explicit row error.
      const outcomes = [a.body.stats, b.body.stats]
        .map((s: { imported: number; errors: number }) => `${s.imported}:${s.errors}`)
        .sort();
      expect(outcomes).toEqual(["0:1", "1:0"]);
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
    }

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const owners = (await client`
      select count(*)::int as n from members
      where tenant_id = ${bunkerId} and external_refs->>'msCounterpartyId' = 'ms-race'`) as {
      n: number;
    }[];
    await client.end();
    expect(owners[0].n).toBe(1);
  });

  it("file without a phone column is rejected with a clear message", async () => {
    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("x");
    sheet.columns = [
      { header: "Имя клиента", key: "name" },
      { header: "Баллы", key: "bonus" },
    ];
    sheet.addRow({ name: "Иванов", bonus: 10 });
    const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
    const response = await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${prohookId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "bad.xlsx" })
      .expect(422);
    expect(String(response.body.message)).toContain("телефон");
  });

  it("moysklad import pulls counterparties with bonusPoints", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "ms-test-token";
    try {
      const report = await request(app.getHttpServer())
        .post("/v1/imports/moysklad")
        .set("Authorization", `Bearer ${await loginSuper()}`)
        .send({ tenantId: bunkerId, dryRun: false })
        .expect(200);
      expect(report.body.stats).toMatchObject({ total: 2, imported: 2 });
      expect(report.body.stats.openingPoints).toBe(320);
    } finally {
      delete process.env.MOYSKLAD_TOKEN_BUNKER;
    }

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const imported = (await client`
      select phone, external_refs->>'msCounterpartyId' as cp from members where tenant_id = ${bunkerId}`) as unknown as {
      phone: string;
      cp: string;
    }[];
    await client.end();
    expect(imported).toHaveLength(2);
    expect(imported.some((r) => r.cp === "ms-cp-1")).toBe(true);
  });

  it("tenant admin cannot import into a foreign network", async () => {
    const xlsx = await buildTeycaXlsx([{ phone: "79001112233", bonus: 10 }]);
    await request(app.getHttpServer())
      .post(`/v1/imports/teyca?tenantId=${bunkerId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", xlsx, { filename: "t.xlsx" })
      .expect(404);
  });

  async function loginSuper(): Promise<string> {
    const existing = await employees.findByLogin("root");
    if (!existing) {
      await employees.create({
        login: "root",
        password: PASSWORD,
        fullName: "Root",
        role: "super_admin",
      });
    }
    return login(app, "root");
  }
});
