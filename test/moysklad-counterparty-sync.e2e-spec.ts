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
import { OutboxService } from "../src/outbox/outbox.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const TOKEN_VALUE = "ms-push-token";
const AUTH = `Bearer ${TOKEN_VALUE}`;
const BASE = "https://api.moysklad.ru/api/remap/1.2";

const BP_UUID = "aaaaaaaa-1111-1111-1111-111111111111";
const EXISTING_CP_UUID = "bbbbbbbb-1111-1111-1111-111111111111";
const POLL_CP_UUID = "bbbbbbbb-2222-2222-2222-222222222222";
const STORE_UUID = "eeeeeeee-1111-1111-1111-111111111111";
const NEW_STORE_UUID = "eeeeeeee-2222-2222-2222-222222222222";

const PHONE_EXISTING = "79271002030"; // контрагент с таким телефоном есть в МойСкладе
const PHONE_NEW = "79271004050"; // контрагента нет — должен быть создан

// Герметичность: реальный .env может нести боевой токен — пиним тестовый.
// Отсутствие токена (тест «без токена») эмулируется удалением переменной.
process.env.MOYSKLAD_TOKEN_BUNKER = TOKEN_VALUE;
delete process.env.MOYSKLAD_TOKEN_PROHOOK;

interface StubResponse {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

const ok = (body: unknown): StubResponse => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(body),
});
const rowsOf = (rows: unknown[]): StubResponse => ok({ rows });

/**
 * Настраиваемый мок MoySklad JSON API: хранит своё состояние (контрагенты,
 * склады, бонусная программа) и журнал вызовов — тесты проверяют, что Лоя
 * действительно искала/создавала/патчила контрагентов.
 */
class MoyskladFake {
  calls: { method: string; path: string }[] = [];
  failNextGet = 0;
  bonusPrograms: Record<string, unknown>[] = [
    {
      id: BP_UUID,
      archived: false,
      meta: { href: `${BASE}/entity/bonusprogram/${BP_UUID}` },
    },
  ];
  counterparties: Record<string, unknown>[] = [];
  stores: Record<string, unknown>[] = [];
  /** Строки для прохода poller'а (filter=updated>=). */
  updatedCounterparties: Record<string, unknown>[] = [];
  private createdSeq = 0;

  handle = async (
    url: string,
    init?: { method?: string; headers: Record<string, string> },
  ): Promise<StubResponse> => {
    if (init?.headers.Authorization !== AUTH) {
      return { ok: false, status: 401, text: async () => "unauthorized" };
    }
    const method = init.method ?? "GET";
    const decoded = decodeURIComponent(url).replace(BASE, "");
    this.calls.push({ method, path: decoded });

    if (this.failNextGet > 0 && method === "GET") {
      this.failNextGet -= 1;
      return { ok: false, status: 503, text: async () => "unavailable" };
    }

    if (decoded.includes("/entity/bonusprogram")) return rowsOf(this.bonusPrograms);

    if (decoded.includes("/entity/counterparty")) {
      if (method === "POST") {
        const body = JSON.parse((init as { body?: string }).body ?? "{}") as Record<string, unknown>;
        const id = `cccccccc-0000-0000-0000-${String(++this.createdSeq).padStart(12, "0")}`;
        const row = {
          id,
          name: body.name,
          phone: body.phone,
          bonusProgram: body.bonusProgram ?? null,
        };
        this.counterparties.push(row);
        return ok(row);
      }
      const byId = /\/entity\/counterparty\/([0-9a-f-]{36})$/.exec(decoded);
      if (byId && method === "PUT") {
        const row = this.counterparties.find((r) => r.id === byId[1]);
        if (!row) return { ok: false, status: 404, text: async () => "not found" };
        Object.assign(row, JSON.parse((init as { body?: string }).body ?? "{}"));
        return ok(row);
      }
      const phoneFilter = /filter=phone=([0-9+]+)/.exec(decoded);
      if (phoneFilter) {
        // Точная фильтрация, как у реального МойСклада: совпадение строки как есть.
        const rows = this.counterparties.filter(
          (r) => r.phone === phoneFilter[1] || r.actualMobilePhone === phoneFilter[1],
        );
        return rowsOf(rows);
      }
      if (decoded.includes("filter=updated>=")) return rowsOf(this.updatedCounterparties);
      const limit = Number(/limit=(\d+)/.exec(decoded)?.[1] ?? 100);
      const offset = Number(/offset=(\d+)/.exec(decoded)?.[1] ?? 0);
      return rowsOf(this.counterparties.slice(offset, offset + limit));
    }

    if (decoded.includes("/entity/store")) {
      const limit = Number(/limit=(\d+)/.exec(decoded)?.[1] ?? 100);
      const offset = Number(/offset=(\d+)/.exec(decoded)?.[1] ?? 0);
      return rowsOf(this.stores.slice(offset, offset + limit));
    }
    return rowsOf([]);
  };

  callsOf(method: string, pathPart: string): { method: string; path: string }[] {
    return this.calls.filter((c) => c.method === method && c.path.includes(pathPart));
  }
}

describe("MoySklad counterparty push (e2e)", () => {
  let app: INestApplication<App>;
  let fake: MoyskladFake;
  let adminToken: string;
  let bunkerId: string;

  const createMember = async (phone: string): Promise<string> => {
    const response = await request(app.getHttpServer())
      .post("/v1/members")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ phone, lastName: "Петров", firstName: "Иван" })
      .expect(201);
    return response.body.member.id as string;
  };

  const outboxState = async (): Promise<{ status: string; attempts: number }[]> => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      return await client`select status, attempts from outbox_events order by created_at`;
    } finally {
      await client.end();
    }
  };

  const memberRef = async (
    memberId: string,
  ): Promise<{ msCounterpartyId: string | null }> => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const rows = await client`
        select external_refs->>'msCounterpartyId' as ms_counterparty_id
        from members where id = ${memberId}`;
      return { msCounterpartyId: rows[0]?.ms_counterparty_id ?? null };
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    fake = new MoyskladFake();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(fake.handle)
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    fake.calls = [];
    fake.counterparties = [];
    fake.stores = [];
    fake.updatedCounterparties = [];
    fake.failNextGet = 0;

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
    const response = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "bn-admin", password: PASSWORD })
      .expect(200);
    adminToken = response.body.accessToken as string;
  });

  it("a registered member becomes a new MoySklad counterparty with the bonus program", async () => {
    const memberId = await createMember(PHONE_NEW);
    await app.get(OutboxService).kick();

    const ref = await memberRef(memberId);
    expect(ref.msCounterpartyId).toMatch(/^cccccccc-/);

    const created = fake.callsOf("POST", "/entity/counterparty");
    expect(created).toHaveLength(1);
    // bonus program first fetched, then carried into the created counterparty
    expect(fake.callsOf("GET", "/entity/bonusprogram")).toHaveLength(1);
    const stored = fake.counterparties.find((row) => row.id === ref.msCounterpartyId);
    expect(stored?.name).toBe("Петров Иван");
    expect(stored?.phone).toBe(PHONE_NEW);
    expect(stored?.bonusProgram).toEqual({
      meta: { href: `${BASE}/entity/bonusprogram/${BP_UUID}`, type: "bonusprogram", mediaType: "application/json" },
    });
  });

  it("an existing counterparty is linked, not duplicated, and gets the bonus-program flag", async () => {
    // Контрагент сохранён в формате +79… — ровно одна из вариаций фильтра его находит.
    fake.counterparties = [
      { id: EXISTING_CP_UUID, name: "Смирнов Алексей", actualMobilePhone: `+${PHONE_EXISTING}` },
    ];
    const memberId = await createMember(PHONE_EXISTING);
    await app.get(OutboxService).kick();

    const ref = await memberRef(memberId);
    expect(ref.msCounterpartyId).toBe(EXISTING_CP_UUID);
    expect(fake.callsOf("POST", "/entity/counterparty")).toHaveLength(0);
    // флаг бонусной программы доставлен существующей строке
    expect(fake.callsOf("PUT", `/entity/counterparty/${EXISTING_CP_UUID}`)).toHaveLength(1);
    expect(fake.counterparties[0].bonusProgram).toEqual({
      meta: { href: `${BASE}/entity/bonusprogram/${BP_UUID}`, type: "bonusprogram", mediaType: "application/json" },
    });
  });

  it("a MoySklad outage retries through the outbox and links on the next attempt", async () => {
    fake.failNextGet = 1;
    const memberId = await createMember(PHONE_NEW);
    await app.get(OutboxService).kick();

    expect((await outboxState())[0].status).toBe("pending");
    expect((await outboxState())[0].attempts).toBe(1);
    expect((await memberRef(memberId)).msCounterpartyId).toBeNull();

    // Репетиция следующей попытки без ожидания бэкоффа.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update outbox_events set next_attempt_at = now()`;
    await client.end();
    await app.get(OutboxService).kick();

    expect((await outboxState())[0].status).toBe("sent");
    expect((await memberRef(memberId)).msCounterpartyId).toMatch(/^cccccccc-/);
  });

  it("a network without a MoySklad token closes the event without failure", async () => {
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    try {
      const memberId = await createMember(PHONE_NEW);
      await app.get(OutboxService).kick();

      expect(await outboxState()).toEqual([{ status: "sent", attempts: 0 }]);
      expect((await memberRef(memberId)).msCounterpartyId).toBeNull();
      expect(fake.calls).toHaveLength(0);
    } finally {
      process.env.MOYSKLAD_TOKEN_BUNKER = TOKEN_VALUE;
    }
  });

  it("backfill links existing counterparties by phone and creates the rest (dryRun then commit)", async () => {
    // Участников создаём без токена: пуш закрывается как sent, база остаётся
    // без связей — ровно состояние, которое разгребает backfill.
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    const memberA = await createMember(PHONE_EXISTING);
    const memberB = await createMember(PHONE_NEW);
    await app.get(OutboxService).kick();
    process.env.MOYSKLAD_TOKEN_BUNKER = TOKEN_VALUE;

    // В МойСкладе уже есть контрагент на телефон A (в цифровом формате).
    fake.counterparties = [
      {
        id: EXISTING_CP_UUID,
        name: "Смирнов Алексей",
        phone: PHONE_EXISTING,
        bonusProgram: { meta: { href: "x" } },
      },
    ];

    const dry = await request(app.getHttpServer())
      .post("/v1/moysklad/counterparties/link")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ dryRun: true })
      .expect(201);
    expect(dry.body).toMatchObject({
      slug: "bunker",
      dryRun: true,
      membersWithoutLink: 2,
      linked: 1,
      created: 1,
      createLimitReached: false,
      remainingWithoutLink: 0,
    });
    // dryRun ничего не пишет
    expect(await memberRef(memberA)).toEqual({ msCounterpartyId: null });
    expect(await memberRef(memberB)).toEqual({ msCounterpartyId: null });

    const commit = await request(app.getHttpServer())
      .post("/v1/moysklad/counterparties/link")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ dryRun: false })
      .expect(201);
    expect(commit.body).toMatchObject({ linked: 1, created: 1, errors: 0 });
    expect((await memberRef(memberA)).msCounterpartyId).toBe(EXISTING_CP_UUID);
    expect((await memberRef(memberB)).msCounterpartyId).toMatch(/^cccccccc-/);
    expect(fake.callsOf("POST", "/entity/counterparty")).toHaveLength(1);

    // Аудит обеих операций.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const audits = await client`
      select count(*)::int n from audit_logs where action = 'moysklad.counterparty_link'`;
    expect(audits[0].n).toBe(2);
    await client.end();
  });

  it("store sync creates unmapped MoySklad warehouses (dryRun then commit)", async () => {
    await request(app.getHttpServer())
      .post("/v1/stores")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Главный", address: "ул. Садовая, 4", city: "Саратов", externalId: STORE_UUID })
      .expect(201);
    fake.stores = [
      { id: STORE_UUID, name: "Главный", archived: false },
      { id: NEW_STORE_UUID, name: "Новый", archived: false, address: null },
      { id: "eeeeeeee-3333-3333-3333-333333333333", name: "Закрытый", archived: true },
    ];

    const dry = await request(app.getHttpServer())
      .post("/v1/moysklad/stores/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({})
      .expect(201);
    expect(dry.body).toMatchObject({
      slug: "bunker",
      dryRun: true,
      total: 3,
      skippedArchived: 1,
      matched: 1,
      created: 1,
    });

    const commit = await request(app.getHttpServer())
      .post("/v1/moysklad/stores/sync")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ dryRun: false })
      .expect(201);
    expect(commit.body).toMatchObject({ created: 1 });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const stores = await client`
      select name, address, city from stores where external_id = ${NEW_STORE_UUID}`;
    expect(stores).toEqual([{ name: "Новый", address: "—", city: "—" }]);
    await client.end();
  });

  it("poller intake backfills the link for a member that predates its counterparty", async () => {
    // Участник зарегистрирован раньше контрагента: пуш закрылся без токена.
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    const memberId = await createMember(PHONE_EXISTING);
    await app.get(OutboxService).kick();
    process.env.MOYSKLAD_TOKEN_BUNKER = TOKEN_VALUE;

    // В МойСкладе появился контрагент бонусной программы на тот же телефон.
    fake.updatedCounterparties = [
      {
        id: POLL_CP_UUID,
        updated: "2026-12-01 10:00:00",
        name: "Смирнов Алексей",
        actualMobilePhone: `+${PHONE_EXISTING}`,
        bonusProgram: { meta: { href: "x" } },
      },
    ];
    const report = await app.get(MoyskladPollerService).pollOnce();
    const bunker = report.tenants.find((t) => t.slug === "bunker");
    // участник уже существует — intake даёт skipped, но связь достроена
    expect(bunker?.counterparties).toMatchObject({ processed: 0, skipped: 1, errors: 0 });

    // Страховка ADR 0014: связь всё равно достроена — будущие продажи
    // этого контрагента начислятся.
    expect((await memberRef(memberId)).msCounterpartyId).toBe(POLL_CP_UUID);
  });
});
