import { Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { domainToASCII } from "node:url";

/** Injectable fetch so tests can stub the MoySklad API. */
export const MOYSKLAD_FETCH = Symbol("MOYSKLAD_FETCH");
export type FetchLike = (
  url: string,
  init?: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/** A webhook subscription row as MoySklad returns it. */
export interface MsWebhookRow {
  id: string;
  url: string;
  entityType?: string;
  /** Live accounts return a single action string; tolerate arrays too. */
  action?: string | string[];
}

export interface MsCounterparty {
  id: string;
  updated?: string;
  name?: string;
  phone?: string;
  actualMobilePhone?: string;
  bonusPoints?: number;
  bonusProgram?: { meta?: { href?: string } } | null;
}

interface MsProduct {
  id: string;
  name?: string;
  article?: string;
  /** Product folder (group), present when fetched with expand=productFolder. */
  productFolder?: { name?: string } | null;
  /** "Минимальная цена" — kopecks as a fixed-point number. */
  minPrice?: { value?: number } | null;
  salePrices?: { value?: number }[];
  archived?: boolean;
}

export interface MsSaleDocument {
  id: string;
  updated?: string;
  meta?: { href?: string };
  name?: string;
  moment?: string;
  /** Document total in kopecks. */
  sum?: number;
  agent?: { meta?: { href?: string } } | null;
  store?: { meta?: { href?: string } } | null;
}

/** Maps a MoySklad product row to the catalog snapshot shape. */
export function toCatalogProduct(row: MsProduct): {
  externalId: string;
  name: string;
  article: string | null;
  groupName: string | null;
  minPriceMinor: number | null;
  salePriceMinor: number | null;
} {
  return {
    externalId: row.id,
    name: row.name ?? row.id,
    article: row.article?.trim() || null,
    groupName: row.productFolder?.name?.trim() || null,
    minPriceMinor:
      row.minPrice?.value !== undefined && row.minPrice.value !== null
        ? Math.max(0, Math.round(Number(row.minPrice.value)))
        : null,
    salePriceMinor:
      row.salePrices?.[0]?.value !== undefined
        ? Math.max(0, Math.round(Number(row.salePrices[0].value)))
        : null,
  };
}

function moyskladToken(slug: string): string {
  const name = `MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`;
  const token = process.env[name];
  if (!token || !token.trim()) {
    throw new ServiceUnavailableException(`МойСклад token is not configured for ${slug}`);
  }
  return token.trim();
}

/**
 * Normalizes a public base URL for webhook registration: Cyrillic domains
 * (loyal.бункер-табак.рф) are converted to punycode so MoySklad always
 * receives an ASCII https URL.
 */
export function toAsciiBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  const ascii = domainToASCII(url.hostname);
  if (ascii) url.hostname = ascii;
  return url.toString().replace(/\/$/, "");
}

/** The URL secret of the incoming webhook endpoint for this network. */
export function moyskladWebhookSecret(slug: string): string {
  const name = `MOYSKLAD_WEBHOOK_SECRET_${slug.toUpperCase().replace(/-/g, "_")}`;
  const secret = process.env[name];
  if (!secret || !secret.trim()) {
    throw new ServiceUnavailableException(
      `МойСклад webhook secret is not configured for ${slug}`,
    );
  }
  return secret.trim();
}

/**
 * Webhook subscriptions Loya registers (ADR 0008): one per entity+action —
 * MoySklad stores a single action per subscription (verified against live
 * accounts, e.g. the Teyca webhooks still active on ProHook).
 */
export const WEBHOOK_TARGETS: { entityType: string; action: string }[] = [
  { entityType: "counterparty", action: "CREATE" },
  { entityType: "counterparty", action: "UPDATE" },
  { entityType: "product", action: "CREATE" },
  { entityType: "product", action: "UPDATE" },
  { entityType: "demand", action: "CREATE" },
  { entityType: "retaildemand", action: "CREATE" },
];

/**
 * Reads counterparties with bonus points from MoySklad JSON API (remap 1.2).
 * Bunker keeps balances in counterparty.bonusPoints (see the audit, §4.2).
 */
@Injectable()
export class MoySkladClient {
  constructor(@Inject(MOYSKLAD_FETCH) private readonly fetchImpl: FetchLike) {}

  /**
   * One request with network retries — the egress to MoySklad is flaky on
   * long pagination runs, and a dropped socket must not kill a whole sync
   * (ProHook's 7k+ products take minutes to walk). HTTP 429 (the account
   * request budget is shared with other integrations: Teyca, opencart,
   * websites) is retried with the server's delay or a polite backoff.
   */
  private async fetchWithRetry(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const delaysMs = [1_000, 4_000, 16_000];
    const rateLimitDelaysMs = [15_000, 30_000, 60_000];
    let lastError: unknown;
    let networkAttempt = 0;
    let rateAttempt = 0;
    for (;;) {
      let response: { ok: boolean; status: number; text: () => Promise<string> };
      try {
        response = await this.fetchImpl(url, {
          headers: {
            // МойСклад отклоняет запросы, у которых Accept-Encoding не
            // gzip/deflate (undici на Node 24 добавляет br/zstd) — пин gzip.
            "Accept-Encoding": "gzip",
            ...headers,
          },
        });
      } catch (error) {
        lastError = error;
        if (networkAttempt >= delaysMs.length) break;
        await new Promise((resolve) => setTimeout(resolve, delaysMs[networkAttempt]));
        networkAttempt += 1;
        continue;
      }
      if (response.status !== 429) return response;
      if (rateAttempt >= rateLimitDelaysMs.length) return response;
      const fallbackDelay = rateLimitDelaysMs[rateAttempt];
      rateAttempt += 1;
      await new Promise((resolve) => setTimeout(resolve, fallbackDelay));
    }
    throw new ServiceUnavailableException(
      `МойСклад API недоступен: ${lastError instanceof Error ? lastError.message : "network error"}`,
    );
  }

  async *counterparties(slug: string): AsyncGenerator<{
    phone: string;
    balance: number;
    firstName: string | null;
    lastName: string | null;
    msCounterpartyId: string;
    raw: Record<string, unknown>;
  }> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      // Без фильтра: server-side filter=bonusProgram отклоняется («неизвестное
      // поле фильтрации»), bonusPoints — стандартное поле контрагента, его
      // фильтром не взять. Идём по всем; импортёр сам пропустит нулевые
      // балансы (opening entry только для balance > 0).
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/counterparty` +
        `?limit=${limit}&offset=${offset}`;
      const response = await this.fetchWithRetry(url, { Authorization: `Bearer ${token}` });
      if (!response.ok) {
        throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
      }
      const body = JSON.parse(await response.text()) as { rows?: MsCounterparty[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        const phone = row.actualMobilePhone ?? row.phone ?? "";
        const balance = Math.max(0, Math.trunc(Number(row.bonusPoints ?? 0) || 0));
        const [lastName, ...first] = (row.name ?? "").split(" ");
        yield {
          phone: phone.trim(),
          balance,
          lastName: lastName || null,
          firstName: first.join(" ") || null,
          msCounterpartyId: row.id,
          raw: row as unknown as Record<string, unknown>,
        };
      }
      if (rows.length < limit) break;
    }
  }

  /**
   * Reads the live (non-archived) product catalog. minPriceMinor mirrors
   * "минимальная цена" — the floor a bonus redemption may not discount a
   * basket line below (the failure Teyca was known for).
   */
  async *products(slug: string): AsyncGenerator<{
    externalId: string;
    name: string;
    article: string | null;
    groupName: string | null;
    minPriceMinor: number | null;
    salePriceMinor: number | null;
    raw: Record<string, unknown>;
  }> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/product` +
        `?limit=${limit}&offset=${offset}` +
        `&expand=productFolder` +
        `&filter=archived=false`;
      const response = await this.fetchWithRetry(url, { Authorization: `Bearer ${token}` });
      if (!response.ok) {
        throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
      }
      const body = JSON.parse(await response.text()) as { rows?: MsProduct[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        yield {
          ...toCatalogProduct(row),
          raw: row as unknown as Record<string, unknown>,
        };
      }
      if (rows.length < limit) break;
    }
  }

  /**
   * Pages entities updated since the given moment, format "YYYY-MM-DD HH:mm:ss"
   * (naive account time). The poller uses this instead of webhooks — one
   * mechanism for catching up on counterparties, sales and products without
   * any push channel. NOTE: the `updatedFrom` list parameter is silently
   * IGNORED by MoySklad (verified 29.11.2026: retaildemand size stayed
   * 241 999); the working filter is `filter=updated>=`.
   */
  async *updatedSince<T extends { id: string; updated?: string }>(
    slug: string,
    entity: "counterparty" | "demand" | "retaildemand" | "product" | "variant",
    sinceMs: string,
  ): AsyncGenerator<T> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/${entity}` +
        `?limit=${limit}&offset=${offset}` +
        `&filter=${encodeURIComponent(`updated>=${sinceMs}`)}`;
      const response = await this.fetchWithRetry(url, { Authorization: `Bearer ${token}` });
      if (!response.ok) {
        throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
      }
      const body = JSON.parse(await response.text()) as { rows?: T[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) yield row;
      if (rows.length < limit) break;
    }
  }

  /** Reads one counterparty by id (webhook follow-up pull). */
  async counterpartyById(slug: string, id: string): Promise<MsCounterparty | null> {
    return this.getById<MsCounterparty>(slug, "counterparty", id);
  }

  /** Reads one product by id (webhook follow-up pull). */
  async productById(slug: string, id: string): Promise<MsProduct | null> {
    return this.getById<MsProduct>(slug, "product", id, "expand=productFolder");
  }

  /** Reads one sales document by id; entity is "demand" or "retaildemand". */
  async saleDocumentById(
    slug: string,
    entity: "demand" | "retaildemand",
    id: string,
  ): Promise<MsSaleDocument | null> {
    return this.getById<MsSaleDocument>(slug, entity, id);
  }

  private async getById<T>(
    slug: string,
    entity: string,
    id: string,
    query?: string,
  ): Promise<T | null> {
    const token = moyskladToken(slug);
    const url =
      `https://api.moysklad.ru/api/remap/1.2/entity/${entity}/${id}` +
      (query ? `?${query}` : "");
    const response = await this.fetchWithRetry(url, { Authorization: `Bearer ${token}` });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
    }
    return JSON.parse(await response.text()) as T;
  }

  /* ---------------------------------------------------------------- */
  /* Webhook registration (admin action, ADR 0008)                     */
  /* ---------------------------------------------------------------- */

  /**
   * Registers the Loya webhook subscriptions for the account: the four
   * entity/action targets pointing at /v1/webhooks/moysklad/:secret.
   * Idempotent — targets whose exact URL is already registered are skipped.
   * Returns the resulting webhook list of the account.
   */
  async registerWebhooks(
    slug: string,
    baseUrl: string,
  ): Promise<{ registered: number; skipped: number; webhooks: MsWebhookRow[] }> {
    const token = moyskladToken(slug);
    const secret = moyskladWebhookSecret(slug);
    const target = `${toAsciiBaseUrl(baseUrl)}/v1/webhooks/moysklad/${secret}`;

    const existing = await this.webhooksList(slug);
    let registered = 0;
    let skipped = 0;
    for (const webhook of WEBHOOK_TARGETS) {
      const duplicate = existing.some(
        (row) =>
          row.url === target &&
          row.entityType === webhook.entityType &&
          (row.action ?? []).includes(webhook.action),
      );
      if (duplicate) {
        skipped += 1;
        continue;
      }
      const response = await this.fetchWithRetryPost(
        `https://api.moysklad.ru/api/remap/1.2/entity/webhook`,
        token,
        { url: target, action: webhook.action, entityType: webhook.entityType },
      );
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад отклонил вебхук для ${webhook.entityType}: HTTP ${response.status}`,
        );
      }
      registered += 1;
    }
    return { registered, skipped, webhooks: await this.webhooksList(slug) };
  }

  /** All webhooks registered in the account. */
  async webhooksList(slug: string): Promise<MsWebhookRow[]> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetry(
      `https://api.moysklad.ru/api/remap/1.2/entity/webhook?limit=100`,
      { Authorization: `Bearer ${token}` },
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
    }
    const body = JSON.parse(await response.text()) as { rows?: MsWebhookRow[] };
    return body.rows ?? [];
  }

  async deleteWebhook(slug: string, id: string): Promise<void> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetryDelete(
      `https://api.moysklad.ru/api/remap/1.2/entity/webhook/${id}`,
      token,
    );
    if (!response.ok && response.status !== 404) {
      throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
    }
  }

  /** POST with a JSON body (the shared FetchLike takes no body argument). */
  private async fetchWithRetryPost(
    url: string,
    token: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    return this.fetchWithRetryBody(url, token, "POST", body);
  }

  private async fetchWithRetryDelete(
    url: string,
    token: string,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    return this.fetchWithRetryBody(url, token, "DELETE", undefined);
  }

  private async fetchWithRetryBody(
    url: string,
    token: string,
    method: "POST" | "DELETE",
    body: unknown,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const delaysMs = [1_000, 4_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
      try {
        return await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (error) {
        lastError = error;
        if (attempt < delaysMs.length) {
          await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
        }
      }
    }
    throw new ServiceUnavailableException(
      `МойСклад API недоступен: ${lastError instanceof Error ? lastError.message : "network error"}`,
    );
  }
}
