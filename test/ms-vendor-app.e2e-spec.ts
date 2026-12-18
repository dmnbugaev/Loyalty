import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createHmac } from "node:crypto";
import { runInNewContext } from "node:vm";
import request from "supertest";
import postgres from "postgres";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { APPS_API_FETCH, type AppsApiFetchLike } from "../src/ms-vendor-app/ms-vendor-app.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const SECRET = "vendor-test-secret";
const APP_ID = "loya-app-id";
const ACCOUNT_ID = "aaaaaaaa-0000-7000-8000-000000000001";

/** Vendor JWT the way MoySklad signs it (HS256, secretKey). */
function vendorJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 }),
  ).toString("base64url");
  const signature = createHmac("sha256", SECRET).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

/** Calls the MoySklad apps API received by the stub, keyed by path. */
const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
let appsApiImpl: (url: string, init?: { method?: string; body?: string }) => { ok: boolean; status: number; text: () => Promise<string> };

const appsApiStub: AppsApiFetchLike = async (url, init) => {
  const path = url.replace(/^https:\/\/apps-api\.moysklad\.ru\/api\/vendor\/1\.0/, "");
  if (path.startsWith("/context/")) {
    return appsApiImpl(path, init);
  }
  calls.push({ method: init?.method ?? "GET", path, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
  return appsApiImpl(path, init);
};

describe("MoySklad vendor app lifecycle (e2e)", () => {
  let app: INestApplication<App>;
  let tenants: TenantsService;

  const put = (url: string) =>
    request(app.getHttpServer())
      .put(url)
      .set("Authorization", `Bearer ${vendorJwt()}`);

  beforeAll(async () => {
    process.env.MS_VENDOR_APP_ID = APP_ID;
    process.env.MS_VENDOR_APP_UID = "loya.vendor";
    process.env.MS_VENDOR_APP_SECRET = SECRET;
    process.env.MS_VENDOR_APP_PUBLIC_BASE = "https://loyalty.прохук.рф";
    process.env.LOYALTY_API_KEY_PROHOOK = "prohook-key";
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APPS_API_FETCH)
      .useValue(appsApiStub)
      .compile();
    app = await bootApp(moduleRef);
    tenants = app.get(TenantsService);
  });

  afterAll(async () => {
    await app.close();
    for (const key of [
      "MS_VENDOR_APP_ID",
      "MS_VENDOR_APP_UID",
      "MS_VENDOR_APP_SECRET",
      "MS_VENDOR_APP_PUBLIC_BASE",
      "LOYALTY_API_KEY_PROHOOK",
    ]) {
      delete process.env[key];
    }
  });

  beforeEach(async () => {
    await truncateAll();
    // truncateAll keeps system_settings — the install kv needs a manual wipe.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      await client`delete from system_settings where key like 'msapp.install.%'`;
    } finally {
      await client.end();
    }
    app.get(RateLimitService).reset();
    calls.length = 0;
    await tenants.create({ slug: "prohook", name: "ПроХук" });
    appsApiImpl = () => ({ ok: true, status: 200, text: async () => "" });
  });

  it("activation without a valid JWT is a 401", async () => {
    await request(app.getHttpServer())
      .put(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", "Bearer not-a-jwt")
      .send({ cause: "Install" })
      .expect(401);
  });

  it("first activation answers SettingsRequired and stores the install", async () => {
    const response = await put(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .send({
        appUid: "loya.vendor",
        accountName: "ИП ПроХук",
        cause: "Install",
        access: [{ resource: "https://api.moysklad.ru/api/remap/1.2", access_token: "ms-json-token" }],
      })
      .expect(200);
    expect(response.body.status).toBe("SettingsRequired");

    const probe = await request(app.getHttpServer())
      .get(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", `Bearer ${vendorJwt()}`)
      .expect(200);
    expect(probe.body.status).toBe("SettingsRequired");
  });

  it("settings flow binds the account to a network and activates", async () => {
    // Activate first: the install record exists, status SettingsRequired.
    await put(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .send({ appUid: "loya.vendor", cause: "Install" })
      .expect(200);

    // The iframe exchanges the contextKey for the account context.
    appsApiImpl = (path) => {
      if (path.startsWith("/context/")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ accountId: ACCOUNT_ID, accountName: "ИП ПроХук" }),
        };
      }
      return { ok: true, status: 200, text: async () => "" };
    };
    const context = await request(app.getHttpServer())
      .post("/v1/ms-app/settings/context")
      .send({ contextKey: "ctx-key" })
      .expect(200);
    expect(context.body.accountId).toBe(ACCOUNT_ID);
    expect(context.body.tenants).toEqual([
      { slug: "prohook", name: "ПроХук", linkedAccountId: null },
    ]);

    // Apply: loyalty settings + Activated status are pushed to MoySklad.
    const applied = await request(app.getHttpServer())
      .post("/v1/ms-app/settings/apply")
      .send({ accountId: ACCOUNT_ID, tenantSlug: "prohook", settingsToken: context.body.settingsToken })
      .expect(200);
    expect(applied.body.ok).toBe(true);
    expect(applied.body.loyaltyUrl).toBe("https://loyalty.xn--j1ahceql.xn--p1ai/v1/ms-loyalty/prohook");

    const loyaltyCall = calls.find((call) => call.path.endsWith("/loyalty"));
    expect(loyaltyCall).toMatchObject({
      method: "PUT",
      body: { url: applied.body.loyaltyUrl, token: "prohook-key", externalSearch: true },
    });
    const statusCall = calls.find((call) => call.path.endsWith("/status"));
    expect(statusCall).toMatchObject({ method: "PUT", body: { status: "Activated" } });

    // Now a Resume (or a repeated activation) answers Activated right away.
    const resumed = await put(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .send({ appUid: "loya.vendor", cause: "Resume" })
      .expect(200);
    expect(resumed.body.status).toBe("Activated");

    // The settings token was single-use.
    await request(app.getHttpServer())
      .post("/v1/ms-app/settings/apply")
      .send({ accountId: ACCOUNT_ID, tenantSlug: "prohook", settingsToken: context.body.settingsToken })
      .expect(401);
  });

  it("suspend keeps the settings, uninstall detaches", async () => {
    await put(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .send({ appUid: "loya.vendor", cause: "Install" })
      .expect(200);
    await request(app.getHttpServer())
      .delete(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", `Bearer ${vendorJwt()}`)
      .send({ cause: "Suspend" })
      .expect(200);
    const probe = await request(app.getHttpServer())
      .get(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", `Bearer ${vendorJwt()}`)
      .expect(200);
    expect(probe.body.status).toBe("SettingsRequired"); // suspended → reactivation needed

    await request(app.getHttpServer())
      .delete(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", `Bearer ${vendorJwt()}`)
      .send({ cause: "Uninstall" })
      .expect(200);
    await request(app.getHttpServer())
      .get(`/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`)
      .set("Authorization", `Bearer ${vendorJwt()}`)
      .expect(404);
  });

  it("keeps the installation pending if MoySklad rejects activation and allows a fresh attempt", async () => {
    const installPath = `/v1/api/moysklad/vendor/1.0/apps/${APP_ID}/${ACCOUNT_ID}`;
    await put(installPath).send({ cause: "Install" }).expect(200);

    let activationStatus = 409;
    appsApiImpl = (path) => {
      const status = path.endsWith("/status") ? activationStatus : 200;
      return { ok: status === 200, status, text: async () => JSON.stringify({ accountId: ACCOUNT_ID }) };
    };

    const apply = async (expectedStatus: number) => {
      const context = await request(app.getHttpServer())
        .post("/v1/ms-app/settings/context").send({ contextKey: "ctx-key" }).expect(200);
      return request(app.getHttpServer()).post("/v1/ms-app/settings/apply")
        .send({ accountId: ACCOUNT_ID, tenantSlug: "prohook", settingsToken: context.body.settingsToken })
        .expect(expectedStatus);
    };
    const failed = await apply(503);
    expect(failed.body.message).toContain("МойСклад не подтвердил активацию");
    await request(app.getHttpServer()).get(installPath)
      .set("Authorization", `Bearer ${vendorJwt()}`).expect(200, { status: "SettingsRequired" });

    activationStatus = 200;
    expect((await apply(200)).body.ok).toBe(true);
  });

  it("shows the HTTP error in the settings page even if the body claims success", async () => {
    const response = await request(app.getHttpServer()).get("/v1/ms-app/settings").expect(200);
    const script = response.text.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    expect(script).toBeDefined();
    const message = { textContent: "", className: "" };
    const button = {
      disabled: false,
      click: () => {},
      addEventListener(_event: string, listener: () => void) { this.click = listener; },
    };
    const select = { value: "prohook", appendChild: () => {} };
    const elements: Record<string, unknown> = { message, apply: button, tenant: select, loading: {}, form: {} };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ json: async () => ({
        accountId: ACCOUNT_ID, settingsToken: "settings-token", tenants: [{ slug: "prohook", name: "ПроХук" }],
      }) })
      .mockResolvedValueOnce({ ok: false, json: async () => ({ ok: true, message: "Активация отклонена" }) });

    runInNewContext(script!, {
      URLSearchParams,
      window: { location: { search: "?contextKey=ctx-key" } },
      document: { getElementById: (id: string) => elements[id], createElement: () => ({}) },
      fetch,
    });
    await vi.waitFor(() => expect(elements.form).toHaveProperty("className", ""));
    button.click();
    await vi.waitFor(() => expect(message).toEqual({ textContent: "Активация отклонена", className: "err" }));
    expect(button.disabled).toBe(false);
  });

  it("settings page is served without X-Frame-Options", async () => {
    const response = await request(app.getHttpServer()).get("/v1/ms-app/settings").expect(200);
    expect(response.headers["x-frame-options"]).toBeUndefined();
    expect(response.headers["content-security-policy"]).toContain("frame-ancestors");
    expect(response.text).toContain("Программа лояльности");
  });
});
