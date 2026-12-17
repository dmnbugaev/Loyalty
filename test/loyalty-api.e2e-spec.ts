import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { StoresService } from "../src/stores/stores.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { MOYSKLAD_FETCH } from "../src/imports/moysklad.client.js";
import { bootApp, truncateAll } from "./helpers.js";

const API_KEY = "loyaltyapi-test-key";
const STORE_MS_ID = "22222222-2222-7000-8000-222222222222";

/** A POS-shaped buyer creation payload (extra fields must be tolerated). */
function posPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    retailStore: {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/retailstore/${STORE_MS_ID}`,
        id: STORE_MS_ID,
        type: "retailstore",
        mediaType: "application/json",
      },
      name: "Алексеевская 7Б",
    },
    meta: {
      href: "https://api.moysklad.ru/api/remap/1.2/entity/counterparty/11111111-1111-7000-8000-111111111111",
      id: "11111111-1111-7000-8000-111111111111",
      type: "counterparty",
      mediaType: "application/json",
    },
    name: "Смирнов Алексей Петрович",
    phone: "+7 927 100-20-30",
    unknownPosField: { ignored: true },
    ...overrides,
  };
}

describe("Loyalty API 1.0 (e2e)", () => {
  let app: INestApplication<App>;
  let tenants: TenantsService;
  let stores: StoresService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(async () => ({ ok: false, status: 404, text: async () => "blocked" }))
      .compile();
    app = await bootApp(moduleRef);
    tenants = app.get(TenantsService);
    stores = app.get(StoresService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.LOYALTY_API_KEY_PROHOOK;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    process.env.LOYALTY_API_KEY_PROHOOK = API_KEY;
    const tenant = await tenants.create({ slug: "prohook", name: "ПроХук" });
    await stores.create(
      { name: "Алексеевская 7Б", address: "Саратов", city: "Саратов", externalId: STORE_MS_ID },
      tenant.id,
    );
  });

  const withToken = (req: request.Test): request.Test =>
    req.set("Lognex-Discount-API-Auth-Token", API_KEY);

  it("missing token is a 401", async () => {
    await request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty/detail")
      .send(posPayload())
      .expect(401);
  });

  it("wrong token is a 401", async () => {
    await request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty/detail")
      .set("Lognex-Discount-API-Auth-Token", "not-the-key")
      .send(posPayload())
      .expect(401);
  });

  it("unknown tenant is a 404", async () => {
    await request(app.getHttpServer())
      .post("/v1/ms-loyalty/nowhere/counterparty/detail")
      .set("Lognex-Discount-API-Auth-Token", API_KEY)
      .send(posPayload())
      .expect(404);
  });

  it("key of another network is a 401 on this network's URL", async () => {
    process.env.LOYALTY_API_KEY_BUNKER = "bunker-key";
    try {
      await request(app.getHttpServer())
        .post("/v1/ms-loyalty/prohook/counterparty/detail")
        .set("Lognex-Discount-API-Auth-Token", "bunker-key")
        .send(posPayload())
        .expect(401);
    } finally {
      delete process.env.LOYALTY_API_KEY_BUNKER;
    }
  });

  it("unknown retail store is a spec-shaped 400", async () => {
    const response = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload({ retailStore: { meta: { id: "33333333-3333-7000-8000-333333333333" } } })))
      .expect(400);
    expect(response.body.errors[0].code).toBe(999);
    expect(response.body.errors[0].parameter).toBe("retailStoreId");
  });

  it("counterparty without phone is rejected with code 999", async () => {
    const response = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload({ phone: undefined })))
      .expect(400);
    expect(response.body.errors[0].code).toBe(999);
    expect(response.body.errors[0].parameter).toBe("phone");
  });

  it("counterparty creation registers a member and replays idempotently", async () => {
    const first = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);
    expect(first.body.id).toBeDefined();
    expect(first.body.msId).toBe("11111111-1111-7000-8000-111111111111");
    expect(first.body.name).toBe("Смирнов Алексей Петрович");
    expect(first.body.phone).toBe("79271002030");
    expect(first.body.discountCardNumber).toMatch(/^\d{7}$/);

    const replay = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);
    expect(replay.body.id).toBe(first.body.id);
  });

  it("counterparty with a known phone links to the existing member", async () => {
    // Create through the API under a different counterparty id but the same
    // phone: must return the SAME member id (alias link), not a second one.
    const first = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);
    const second = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(
        posPayload({
          meta: {
            href: "https://api.moysklad.ru/api/remap/1.2/entity/counterparty/44444444-4444-7000-8000-444444444444",
            id: "44444444-4444-7000-8000-444444444444",
          },
          name: "Смирнов А. П.",
        }),
      ))
      .expect(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.msId).toBe("44444444-4444-7000-8000-444444444444");

    // And the original counterparty id still resolves to the same member.
    const again = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);
    expect(again.body.id).toBe(first.body.id);
  });

  it("search finds the buyer by phone, card number and name", async () => {
    const created = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);

    const byPhone = await withToken(request(app.getHttpServer())
      .get("/v1/ms-loyalty/prohook/counterparty?search=79271002030&retailStoreId=" + STORE_MS_ID))
      .expect(200);
    expect(byPhone.body.rows).toHaveLength(1);
    expect(byPhone.body.rows[0].id).toBe(created.body.id);
    expect(byPhone.body.rows[0].msId).toBe("11111111-1111-7000-8000-111111111111");

    const byCard = await withToken(request(app.getHttpServer())
      .get(
        `/v1/ms-loyalty/prohook/counterparty?search=${created.body.discountCardNumber}&retailStoreId=${STORE_MS_ID}`,
      ))
      .expect(200);
    expect(byCard.body.rows[0].id).toBe(created.body.id);

    const byName = await withToken(request(app.getHttpServer())
      .get(`/v1/ms-loyalty/prohook/counterparty?search=${encodeURIComponent("Смирнов")}&retailStoreId=${STORE_MS_ID}`))
      .expect(200);
    expect(byName.body.rows).toHaveLength(1);

    const empty = await withToken(request(app.getHttpServer())
      .get(`/v1/ms-loyalty/prohook/counterparty?search=${encodeURIComponent("Несуществующий")}&retailStoreId=${STORE_MS_ID}`))
      .expect(200);
    expect(empty.body.rows).toEqual([]);
  });

  it("search without retailStoreId is a spec-shaped 400", async () => {
    const response = await withToken(request(app.getHttpServer())
      .get("/v1/ms-loyalty/prohook/counterparty?search=79271002030"))
      .expect(400);
    expect(response.body.errors[0].code).toBe(999);
  });

  it("detail returns the live balance by member id and by counterparty id", async () => {
    const created = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty")
      .send(posPayload()))
      .expect(201);

    const byMemberId = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty/detail")
      .send(posPayload({ meta: { href: "x", id: created.body.id } })))
      .expect(200);
    expect(byMemberId.body).toEqual({ bonusProgram: { agentBonusBalance: 0 } });

    const byMsId = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty/detail")
      .send(posPayload()))
      .expect(200);
    expect(byMsId.body.bonusProgram.agentBonusBalance).toBe(0);

    const unknown = await withToken(request(app.getHttpServer())
      .post("/v1/ms-loyalty/prohook/counterparty/detail")
      .send(
        posPayload({
          meta: { href: "x", id: "55555555-5555-7000-8000-555555555555" },
          phone: "+7 900 000-00-00",
        }),
      ))
      .expect(400);
    expect(unknown.body.errors[0].code).toBe(999);
  });
});
