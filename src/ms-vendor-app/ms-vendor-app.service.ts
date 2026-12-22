import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { and, eq, sql } from "drizzle-orm";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { domainToUnicode } from "node:url";
import { DB, type Db } from "../database/database.module.js";
import { systemSettings, tenants } from "../database/schema.js";

/** Injectable fetch so tests can stub the MoySklad apps API. */
export const APPS_API_FETCH = Symbol("APPS_API_FETCH");

export type AppsApiFetchLike = (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

const APPS_API_BASE = "https://apps-api.moysklad.ru/api/vendor/1.0";
const INSTALL_KEY_PREFIX = "msapp.install.";
/** One-time settings tokens for the iframe (single-instance deployment). */
const SETTINGS_TOKEN_TTL_MS = 15 * 60 * 1000;
/** Vendor API JWTs live at most 300 s (maxTokenLifetime). */
const APP_JWT_TTL_SECONDS = 240;

export interface MsAppInstall {
  accountId: string;
  accountName?: string;
  appUid?: string;
  /** Activation status in the MoySklad lifecycle. */
  status: "pending_settings" | "Activated" | "suspended" | "uninstalled";
  /** JSON API access token granted at activation (for future use). */
  accessToken?: string;
  tenantSlug?: string;
  loyaltyUrl?: string;
  updatedAt: string;
}

/**
 * Vendor API 1.0 lifecycle for the private loyalty solution: activation
 * callbacks from MoySklad, the settings iframe that binds a MoySklad
 * account to a Loya network, and the apps-api calls that push the loyalty
 * settings (baseurl + token + external search) and flip the status to
 * Activated. Docs: dev.moysklad.ru/doc/api/vendor/1.0.
 */
@Injectable()
export class MsVendorAppService {
  private readonly logger = new Logger(MsVendorAppService.name);
  private readonly settingsTokens = new Map<string, { accountId: string; expiresAt: number }>();

  constructor(
    private readonly config: ConfigService,
    @Inject(APPS_API_FETCH) private readonly fetchImpl: AppsApiFetchLike,
    @Inject(DB) private readonly db: Db,
  ) {}

  private require(name: string): string {
    const value = this.config.get<string>(`msVendorApp.${name}`);
    if (!value) {
      throw new ServiceUnavailableException(
        "MoySklad vendor app is not configured (MS_VENDOR_APP_* env)",
      );
    }
    return value;
  }

  get appId(): string {
    return this.require("appId");
  }

  private get appUid(): string {
    return this.require("appUid");
  }

  private get secret(): string {
    return this.require("secret");
  }

  /** Verifies the Authorization: Bearer JWT MoySklad signs with the app secret. */
  verifyVendorJwt(authorization: string | undefined): void {
    const presented = authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!presented) throw new UnauthorizedException("Unauthorized");
    const parts = presented.split(".");
    if (parts.length !== 3) throw new UnauthorizedException("Unauthorized");
    const payload = Buffer.from(parts[1], "base64url");
    const signature = Buffer.from(parts[2], "base64url");
    const expected = createHmac("sha256", this.secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest();
    const same = signature.length === expected.length && timingSafeEqual(signature, expected);
    if (!same) throw new UnauthorizedException("Unauthorized");
    let claims: { exp?: number };
    try {
      claims = JSON.parse(payload.toString("utf8")) as { exp?: number };
    } catch {
      throw new UnauthorizedException("Unauthorized");
    }
    if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now()) {
      throw new UnauthorizedException("Unauthorized");
    }
  }

  /** HS256 JWT for our calls to apps-api (sub=appUid, jti one-time, ≤300 s). */
  private signAppJwt(): string {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const iat = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({ sub: this.appUid, iat, exp: iat + APP_JWT_TTL_SECONDS, jti: randomUUID() }),
    ).toString("base64url");
    const signature = createHmac("sha256", this.secret).update(`${header}.${payload}`).digest("base64url");
    return `${header}.${payload}.${signature}`;
  }

  private async appsApi(
    method: "PUT" | "POST",
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; status: number; body: string }> {
    const response = await this.fetchImpl(`${APPS_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.signAppJwt()}`,
        "Content-Type": "application/json",
        "Accept-Encoding": "gzip",
      },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, status: response.status, body: await response.text() };
  }

  /* ------------------------------------------------------------------ */
  /* Install state (system_settings kv)                                  */
  /* ------------------------------------------------------------------ */

  async loadInstall(accountId: string): Promise<MsAppInstall | null> {
    const [row] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, INSTALL_KEY_PREFIX + accountId))
      .limit(1);
    return (row?.value as MsAppInstall | undefined) ?? null;
  }

  private async saveInstall(install: MsAppInstall): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({
        key: INSTALL_KEY_PREFIX + install.accountId,
        value: install,
        description: "Установка решения Лоя (MoySklad Vendor API, <loyaltyApi/>)",
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: install, updatedAt: new Date() },
      });
  }

  /** Networks with a configured LOYALTY_API_KEY_<SLUG>, + link state. */
  async listConfigurableTenants(): Promise<{ slug: string; name: string; linkedAccountId: string | null }[]> {
    const rows = await this.db
      .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
      .from(tenants)
      .where(eq(tenants.status, "active"));
    const installs = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(sql`key like ${INSTALL_KEY_PREFIX + "%"}`);
    const activeInstalls = installs
      .map((row) => row.value as MsAppInstall)
      .filter((install) => install.status === "Activated" || install.status === "pending_settings");
    const result: { slug: string; name: string; linkedAccountId: string | null }[] = [];
    for (const tenant of rows) {
      const name = `LOYALTY_API_KEY_${tenant.slug.toUpperCase().replace(/-/g, "_")}`;
      if (!process.env[name]) continue;
      const linked = activeInstalls.find((install) => install.tenantSlug === tenant.slug);
      result.push({ slug: tenant.slug, name: tenant.name, linkedAccountId: linked?.accountId ?? null });
    }
    return result;
  }

  /* ------------------------------------------------------------------ */
  /* Activation / deactivation callbacks                                 */
  /* ------------------------------------------------------------------ */

  /**
   * PUT /apps/{appId}/{accountId} — Install or Resume. First activation
   * answers SettingsRequired: the owner binds the account through the
   * settings iframe before the solution turns Activated.
   */
  async activate(accountId: string, body: Record<string, unknown>): Promise<{ status: string }> {
    const access = Array.isArray(body.access) ? body.access : [];
    const accessToken = access
      .map((entry) => (typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {}))
      .map((entry) => (typeof entry.access_token === "string" ? entry.access_token : null))
      .find((token): token is string => token !== null);
    const existing = await this.loadInstall(accountId);
    const cause = typeof body.cause === "string" ? body.cause : "Install";
    if (cause === "Resume" && existing?.status === "Activated") {
      // Settings survived the suspend — nothing to reconfigure.
      return { status: "Activated" };
    }
    await this.saveInstall({
      accountId,
      accountName: typeof body.accountName === "string" ? body.accountName : undefined,
      appUid: typeof body.appUid === "string" ? body.appUid : existing?.appUid,
      status: existing?.tenantSlug ? "Activated" : "pending_settings",
      accessToken: accessToken ?? existing?.accessToken,
      tenantSlug: existing?.tenantSlug,
      loyaltyUrl: existing?.loyaltyUrl,
      updatedAt: new Date().toISOString(),
    });
    return { status: existing?.tenantSlug ? "Activated" : "SettingsRequired" };
  }

  /** DELETE /apps/{appId}/{accountId} — Suspend or Uninstall. */
  async deactivate(accountId: string, body: Record<string, unknown>): Promise<void> {
    const existing = await this.loadInstall(accountId);
    if (!existing) return;
    const cause = typeof body.cause === "string" ? body.cause : "Uninstall";
    await this.saveInstall({
      ...existing,
      status: cause === "Suspend" ? "suspended" : "uninstalled",
      updatedAt: new Date().toISOString(),
    });
  }

  async status(accountId: string): Promise<{ status: string }> {
    const existing = await this.loadInstall(accountId);
    if (!existing || existing.status === "uninstalled") {
      throw new NotFoundException("Solution is not connected");
    }
    return { status: existing.status === "Activated" ? "Activated" : "SettingsRequired" };
  }

  /* ------------------------------------------------------------------ */
  /* Settings iframe: context exchange + binding                         */
  /* ------------------------------------------------------------------ */

  /** Exchanges the iframe contextKey for the account context (one-time). */
  async exchangeContext(contextKey: string): Promise<{ accountId: string; accountName?: string }> {
    const response = await this.appsApi("POST", `/context/${encodeURIComponent(contextKey)}`, {});
    if (!response.ok) {
      throw new UnauthorizedException("Ключ контекста недействителен или истёк");
    }
    const context = JSON.parse(response.body || "{}") as {
      accountId?: string;
      accountName?: string;
    };
    if (!context.accountId) {
      throw new UnauthorizedException("Ключ контекста недействителен или истёк");
    }
    return { accountId: context.accountId, accountName: context.accountName };
  }

  /** Issues a one-time settings token after a successful context exchange. */
  issueSettingsToken(accountId: string): string {
    for (const [token, entry] of this.settingsTokens) {
      if (entry.expiresAt < Date.now()) this.settingsTokens.delete(token);
    }
    const token = randomUUID().replace(/-/g, "");
    this.settingsTokens.set(token, { accountId, expiresAt: Date.now() + SETTINGS_TOKEN_TTL_MS });
    return token;
  }

  private consumeSettingsToken(token: string, accountId: string): void {
    const entry = this.settingsTokens.get(token);
    this.settingsTokens.delete(token);
    if (!entry || entry.expiresAt < Date.now() || entry.accountId !== accountId) {
      throw new UnauthorizedException("Сессия настройки истекла — откройте окно заново");
    }
  }

  /**
   * Binds the MoySklad account to the network and pushes the loyalty
   * settings: baseurl + access token + external buyer search. Then flips
   * the solution status to Activated.
   */
  async applySettings(
    accountId: string,
    tenantSlug: string,
    settingsToken: string,
  ): Promise<{ ok: true; loyaltyUrl: string }> {
    this.consumeSettingsToken(settingsToken, accountId);
    const keyName = `LOYALTY_API_KEY_${tenantSlug.toUpperCase().replace(/-/g, "_")}`;
    const key = process.env[keyName];
    if (!key) throw new BadRequestException("Сеть не настроена для кассы МойСклад");

    const [tenant] = await this.db
      .select({ id: tenants.id })
      .from(tenants)
      .where(and(eq(tenants.slug, tenantSlug), eq(tenants.status, "active")))
      .limit(1);
    if (!tenant) throw new BadRequestException("Неизвестная сеть");

    const linked = await this.listConfigurableTenants();
    const occupied = linked.find((entry) => entry.slug === tenantSlug && entry.linkedAccountId && entry.linkedAccountId !== accountId);
    if (occupied) {
      throw new BadRequestException("Эта сеть уже привязана к другому аккаунту МойСклад");
    }

    const base = this.config.getOrThrow<string>("msVendorApp.publicBase");
    const parsed = new URL(base);
    // MoySklad support requires the Cyrillic provider hostname for ProHook.
    const hostname = tenantSlug === "prohook" ? domainToUnicode(parsed.hostname) : parsed.hostname;
    const providerBase = `${parsed.protocol}//${hostname}${
      parsed.port ? `:${parsed.port}` : ""
    }`;
    const loyaltyUrl = `${providerBase}/v1/ms-loyalty/${tenantSlug}`;
    const loyalty = await this.appsApi("PUT", `/apps/${this.appId}/${accountId}/loyalty`, {
      url: loyaltyUrl,
      token: key,
      externalSearch: true,
    });
    if (!loyalty.ok) {
      this.logger.error(`loyalty settings push failed for ${accountId}: HTTP ${loyalty.status}`);
      throw new ServiceUnavailableException("МойСклад не принял настройки лояльности — попробуйте ещё раз");
    }
    const status = await this.appsApi("PUT", `/apps/${this.appId}/${accountId}/status`, {
      status: "Activated",
    });
    if (!status.ok) {
      this.logger.error(`status push failed for ${accountId}: HTTP ${status.status}`);
      throw new ServiceUnavailableException(
        "МойСклад не подтвердил активацию решения. Откройте настройки решения заново и повторите привязку.",
      );
    }
    const existing = await this.loadInstall(accountId);
    await this.saveInstall({
      accountId,
      appUid: existing?.appUid ?? this.appUid,
      accountName: existing?.accountName,
      accessToken: existing?.accessToken,
      status: "Activated",
      tenantSlug,
      loyaltyUrl,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true, loyaltyUrl };
  }
}
