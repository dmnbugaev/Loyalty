import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { domainToASCII } from 'node:url';

/** Injectable fetch so tests can stub the MoySklad API. */
export const MOYSKLAD_FETCH = Symbol('MOYSKLAD_FETCH');

/** How long a 403 (API access disabled, code 1061) stops calls for a token. */
const MS_403_COOLDOWN_MS = 5 * 60_000;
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

export interface MsSalePosition {
  id: string;
  quantity?: number;
  /** Base unit price, kopecks (discounts do not touch it). */
  price?: number;
  /** Discount percent as MoySklad computed it. */
  discount?: number;
  /**
   * Unit price after the discount, kopecks. MoySklad returns it in reads but
   * silently drops it on writes (ADR 0027) — never patch through this field.
   */
  discountedPrice?: number;
  /** The sold good: product / variant / service / bundle meta. */
  assortment?: { meta?: { href?: string } } | null;
  meta?: { href?: string };
}

export interface MsSaleDocument {
  id: string;
  updated?: string;
  meta?: { href?: string };
  name?: string;
  moment?: string;
  /** Document total in kopecks. */
  sum?: number;
  /** false on an un-applied (отменённый) document. */
  applicable?: boolean;
  agent?: { meta?: { href?: string } } | null;
  store?: { meta?: { href?: string } } | null;
  /** The base sale of a return document (retailsalesreturn). */
  retailDemand?: { meta?: { href?: string } } | null;
  /** Present when fetched with expand=positions. */
  positions?: { rows?: MsSalePosition[] } | null;
}

export interface MsStore {
  id: string;
  name?: string;
  archived?: boolean;
  address?: string | null;
}

/** A retail shift row as MoySklad returns it (cash-register audit walks). */
export interface MsRetailShift {
  id: string;
  name?: string;
  moment?: string;
  /** Absent while the shift is still open. */
  closeDate?: string | null;
  /** Cash takings of the shift, kopecks. */
  proceedsCash?: number;
  retailStore?: { meta?: { href?: string } } | null;
}

/** A shift-bound drawer operation: retaildrawercashout / retaildrawercashin. */
export interface MsRetailDrawerOperation {
  id: string;
  name?: string;
  moment?: string;
  /** Kopecks. */
  sum?: number;
  retailShift?: { meta?: { href?: string } } | null;
}

/**
 * A retail receipt (retaildemand) with the payment split the register audit
 * needs: `cashSum` / `noCashSum` are only present on retail documents.
 */
export interface MsRetailDemandReceipt {
  id: string;
  name?: string;
  moment?: string;
  updated?: string;
  /** Document total, kopecks. */
  sum?: number;
  cashSum?: number;
  noCashSum?: number;
  retailStore?: { meta?: { href?: string } } | null;
}

/** What Loya sends when it registers a member as a MoySklad counterparty (ADR 0014). */
export interface MsCounterpartyCreateInput {
  name: string;
  /** Canonical digits, 7XXXXXXXXXX. */
  phone: string;
  /** meta.href of the account's bonus program, when the account has one. */
  bonusProgramHref?: string | null;
}

/**
 * Canonical phone digits of a counterparty row (8→7, 10-digit → 7-prefixed),
 * "" when absent — the same normalization Loya applies to member phones.
 */
export function counterpartyPhoneDigits(
  row: Pick<MsCounterparty, 'phone' | 'actualMobilePhone'>,
): string {
  const raw = (row.actualMobilePhone ?? row.phone ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('8'))
    return `7${digits.slice(1)}`;
  if (digits.length === 10) return `7${digits}`;
  return digits;
}

/**
 * HTTP 412 on counterparty creation: MoySklad rejects a phone it already
 * keeps (its own duplicate check normalizes the number). Recoverable — the
 * caller re-searches and links the existing row instead of retrying blindly.
 */
export class MoyskladCounterpartyConflictError extends Error {
  readonly status = 412;
  constructor(detail: string) {
    super(`МойСклад отклонил создание контрагента: HTTP 412 (${detail})`);
    this.name = "MoyskladCounterpartyConflictError";
  }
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
  const name = `MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, '_')}`;
  const token = process.env[name];
  if (!token || !token.trim()) {
    throw new ServiceUnavailableException(
      `МойСклад token is not configured for ${slug}`,
    );
  }
  return token.trim();
}

/** True when the network has an API token — the push direction is possible. */
export function hasMoyskladToken(slug: string): boolean {
  const name = `MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, '_')}`;
  return Boolean(process.env[name]?.trim());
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
  return url.toString().replace(/\/$/, '');
}

/** The URL secret of the incoming webhook endpoint for this network. */
export function moyskladWebhookSecret(slug: string): string {
  const name = `MOYSKLAD_WEBHOOK_SECRET_${slug.toUpperCase().replace(/-/g, '_')}`;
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
  { entityType: 'counterparty', action: 'CREATE' },
  { entityType: 'counterparty', action: 'UPDATE' },
  { entityType: 'product', action: 'CREATE' },
  { entityType: 'product', action: 'UPDATE' },
  { entityType: 'demand', action: 'CREATE' },
  { entityType: 'retaildemand', action: 'CREATE' },
  // Sale edits (ADR 0016): the cashier may add positions after creation —
  // the discount patch recomputes on the update (recompute-and-diff guard
  // keeps repeated UPDATE events loop-free).
  { entityType: 'demand', action: 'UPDATE' },
  { entityType: 'retaildemand', action: 'UPDATE' },
  // Returns (17.12 приёмка): a conducted retailsalesreturn reverses the
  // receipt's accrual and returns the spent points (full returns only;
  // partial returns surface in the audit for the manual ops refund flow).
  { entityType: 'retailsalesreturn', action: 'CREATE' },
];

/**
 * Number formats a counterparty phone may be stored in, derived from the
 * canonical 7XXXXXXXXXX digits: bare and "+7", the 8-prefixed form staff
 * enters, and the 10-digit local form without any country code. Deduped.
 */
function phoneNumberCandidates(phone: string): string[] {
  const candidates = new Set<string>();
  if (phone.length === 11 && phone.startsWith("7")) {
    candidates.add(phone);
    candidates.add(`+${phone}`);
    candidates.add(`8${phone.slice(1)}`);
    candidates.add(phone.slice(1));
  } else {
    candidates.add(phone);
    candidates.add(`+${phone}`);
  }
  return [...candidates];
}

/**
 * Exact-equality filter variants for a counterparty phone lookup. MoySklad
 * keeps phones as typed, so every normalized candidate is tried in BOTH
 * phone fields (phone and actualMobilePhone); a row is accepted only when
 * its normalized digits equal the query.
 */
function phoneFilterVariants(phone: string): string[] {
  const variants: string[] = [];
  for (const field of ["phone", "actualMobilePhone"]) {
    for (const candidate of phoneNumberCandidates(phone)) {
      variants.push(
        `filter=${encodeURIComponent(`${field}=${candidate}`)}`,
      );
    }
  }
  return variants;
}

/**
 * Reads counterparties with bonus points from MoySklad JSON API (remap 1.2).
 * Bunker keeps balances in counterparty.bonusPoints (see the audit, §4.2).
 */
@Injectable()
export class MoySkladClient {
  constructor(@Inject(MOYSKLAD_FETCH) private readonly fetchImpl: FetchLike) {}

  /**
   * Per-token cooldown after МойСклад answered 403 (2026-12-27: «Отсутствует
   * доступ к API для данного пользователя», код 1061 — МС отключила API
   * пользователю после шторма, как и 16.12). Every further request during
   * the block only storms a closed door and prolongs the ban, so once a 403
   * is seen all calls for this token fail fast for the cooldown window.
   */
  private readonly blockedUntilByToken = new Map<string, number>();

  /**
   * One request with network and temporary-5xx retries — the egress to
   * MoySklad is flaky on long pagination runs, and a dropped socket must not
   * kill a whole sync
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
    let httpAttempt = 0;
    let rateAttempt = 0;
    const bearer =
      typeof headers.Authorization === 'string' && headers.Authorization.startsWith('Bearer ')
        ? headers.Authorization
        : undefined;
    if (bearer && Date.now() < (this.blockedUntilByToken.get(bearer) ?? 0)) {
      throw new ServiceUnavailableException(
        'МойСклад API недоступен: доступ к API заблокирован (HTTP 403), пауза перед повтором',
      );
    }
    for (;;) {
      let response: {
        ok: boolean;
        status: number;
        text: () => Promise<string>;
      };
      try {
        response = await this.fetchImpl(url, {
          headers: {
            // МойСклад отклоняет запросы, у которых Accept-Encoding не
            // gzip/deflate (undici на Node 24 добавляет br/zstd) — пин gzip.
            'Accept-Encoding': 'gzip',
            ...headers,
          },
        });
      } catch (error) {
        lastError = error;
        if (networkAttempt >= delaysMs.length) break;
        await new Promise((resolve) =>
          setTimeout(resolve, delaysMs[networkAttempt]),
        );
        networkAttempt += 1;
        continue;
      }
      if (response.status >= 500 && httpAttempt < delaysMs.length) {
        await new Promise((resolve) =>
          setTimeout(resolve, delaysMs[httpAttempt]),
        );
        httpAttempt += 1;
        continue;
      }
      if (response.status !== 429) {
        if (response.ok && bearer) {
          this.blockedUntilByToken.delete(bearer);
        } else if (response.status === 403 && bearer) {
          this.blockedUntilByToken.set(bearer, Date.now() + MS_403_COOLDOWN_MS);
        }
        return response;
      }
      if (rateAttempt >= rateLimitDelaysMs.length) return response;
      const fallbackDelay = rateLimitDelaysMs[rateAttempt];
      rateAttempt += 1;
      await new Promise((resolve) => setTimeout(resolve, fallbackDelay));
    }
    throw new ServiceUnavailableException(
      `МойСклад API недоступен: ${lastError instanceof Error ? lastError.message : 'network error'}`,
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
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
      }
      const body = JSON.parse(await response.text()) as {
        rows?: MsCounterparty[];
      };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        const phone = row.actualMobilePhone ?? row.phone ?? '';
        const balance = Math.max(
          0,
          Math.trunc(Number(row.bonusPoints ?? 0) || 0),
        );
        const [lastName, ...first] = (row.name ?? '').split(' ');
        yield {
          phone: phone.trim(),
          balance,
          lastName: lastName || null,
          firstName: first.join(' ') || null,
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
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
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
    entity:
      | 'counterparty'
      | 'demand'
      | 'retaildemand'
      | 'retailsalesreturn'
      | 'product'
      | 'variant',
    sinceMs: string,
  ): AsyncGenerator<T> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/${entity}` +
        `?limit=${limit}&offset=${offset}` +
        `&filter=${encodeURIComponent(`updated>=${sinceMs}`)}`;
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
      }
      const body = JSON.parse(await response.text()) as { rows?: T[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) yield row;
      if (rows.length < limit) break;
    }
  }

  /**
   * Lists any cash-register entity page by page with a raw filter expression
   * (read-only walks for the nightly register audit; the filter is usually a
   * `moment>=…;moment<=…` window). Shares the 429/5xx/403 behaviour of the
   * other walkers.
   */
  async *listEntity<T>(
    slug: string,
    entity:
      | 'retailshift'
      | 'retaildrawercashout'
      | 'retaildrawercashin'
      | 'retaildemand'
      | 'retailsalesreturn'
      | 'retailstore',
    filter?: string,
    expand?: string,
  ): AsyncGenerator<T> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/${entity}` +
        `?limit=${limit}&offset=${offset}` +
        (filter ? `&filter=${encodeURIComponent(filter)}` : '') +
        (expand ? `&expand=${expand}` : '');
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
      }
      const body = JSON.parse(await response.text()) as { rows?: T[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) yield row;
      if (rows.length < limit) break;
    }
  }

  /** Reads one counterparty by id (webhook follow-up pull). */
  async counterpartyById(
    slug: string,
    id: string,
  ): Promise<MsCounterparty | null> {
    return this.getById<MsCounterparty>(slug, 'counterparty', id);
  }

  /** Reads one product by id (webhook follow-up pull). */
  async productById(slug: string, id: string): Promise<MsProduct | null> {
    return this.getById<MsProduct>(slug, 'product', id, 'expand=productFolder');
  }

  /** Reads one sales document by id; entity is "demand" or "retaildemand". */
  async saleDocumentById(
    slug: string,
    entity: 'demand' | 'retaildemand',
    id: string,
    query?: string,
  ): Promise<MsSaleDocument | null> {
    return this.getById<MsSaleDocument>(slug, entity, id, query);
  }

  /** Reads one retail return by id (webhook follow-up pull). */
  async salesReturnById(
    slug: string,
    id: string,
    query?: string,
  ): Promise<MsSaleDocument | null> {
    return this.getById<MsSaleDocument>(slug, 'retailsalesreturn', id, query);
  }

  /**
   * Rewrites one document position (ADR 0016): pass `{discount: percent}`.
   * The `discountedPrice` (kopecks) alternative documented by ADR 0016 does
   * NOT work — MoySklad answers 200 and silently drops the value (verified
   * experimentally 2026-12-16, ADR 0027) — so the discount must always go
   * through the percent field.
   */
  async patchSalePosition(
    slug: string,
    entity: 'demand' | 'retaildemand',
    docId: string,
    positionId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetryBody(
      `https://api.moysklad.ru/api/remap/1.2/entity/${entity}/${docId}/positions/${positionId}`,
      token,
      'PUT',
      data,
      true,
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад отклонил обновление позиции документа: HTTP ${response.status}`,
      );
    }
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
      (query ? `?${query}` : '');
    const response = await this.fetchWithRetry(url, {
      Authorization: `Bearer ${token}`,
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад API вернул HTTP ${response.status}`,
      );
    }
    return JSON.parse(await response.text()) as T;
  }

  /* ---------------------------------------------------------------- */
  /* Counterparty push (Loya → MoySklad, ADR 0014)                     */
  /* ---------------------------------------------------------------- */

  /** Cached meta.href of the account's bonus program (slug → href | null). */
  private readonly bonusProgramCache = new Map<string, string | null>();

  /**
   * The account's bonus program meta.href (first non-archived), cached per
   * slug. Counterparties Loya creates carry this flag — the same membership
   * marker the intake poller filters on (syncCounterpartyRow). Accounts
   * without a bonus program return null; the msCounterpartyId link alone is
   * enough for sale accruals.
   */
  async bonusProgramHref(slug: string): Promise<string | null> {
    const cached = this.bonusProgramCache.get(slug);
    if (cached !== undefined) return cached;
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetry(
      `https://api.moysklad.ru/api/remap/1.2/entity/bonusprogram?limit=100`,
      { Authorization: `Bearer ${token}` },
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад API вернул HTTP ${response.status}`,
      );
    }
    const body = JSON.parse(await response.text()) as {
      rows?: { id: string; archived?: boolean; meta?: { href?: string } }[];
    };
    const href =
      (body.rows ?? []).find((row) => row.archived !== true && row.meta?.href)
        ?.meta?.href ?? null;
    this.bonusProgramCache.set(slug, href);
    return href;
  }

  /**
   * Finds a counterparty by canonical phone digits. MoySklad keeps phones as
   * typed, so exact-equality filters are tried in the formats the accounts
   * actually store (see phoneFilterVariants); a row is accepted only when its
   * normalized digits equal the query. Staff-entered formatted numbers that
   * no exact filter matches are picked up by the backfill walk instead.
   */
  async searchCounterpartyByPhone(
    slug: string,
    phone: string,
  ): Promise<MsCounterparty | null> {
    return (await this.searchAllCounterpartiesByPhone(slug, phone))[0] ?? null;
  }

  /**
   * Every counterparty whose normalized digits equal the phone, deduped by
   * id across the filter variants. The create-412 recovery uses this to tell
   * one recoverable match apart from duplicates that need manual resolution.
   */
  async searchAllCounterpartiesByPhone(
    slug: string,
    phone: string,
  ): Promise<MsCounterparty[]> {
    const token = moyskladToken(slug);
    const found = new Map<string, MsCounterparty>();
    for (const variant of phoneFilterVariants(phone)) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/counterparty` +
        `?limit=10&${variant}`;
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      // A rejected filter field is an account quirk, not a failure — try the next form.
      if (response.status === 400) continue;
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
      }
      const body = JSON.parse(await response.text()) as {
        rows?: MsCounterparty[];
      };
      for (const row of body.rows ?? []) {
        if (counterpartyPhoneDigits(row) === phone) found.set(row.id, row);
      }
    }
    return [...found.values()];
  }

  /** Creates a counterparty (ADR 0014). Returns the created row. */
  async createCounterparty(
    slug: string,
    input: MsCounterpartyCreateInput,
  ): Promise<MsCounterparty> {
    const token = moyskladToken(slug);
    const body: Record<string, unknown> = {
      name: input.name,
      phone: input.phone,
    };
    if (input.bonusProgramHref) {
      body.bonusProgram = {
        meta: {
          href: input.bonusProgramHref,
          type: 'bonusprogram',
          mediaType: 'application/json',
        },
      };
    }
    const response = await this.fetchWithRateLimitRetryPost(
      `https://api.moysklad.ru/api/remap/1.2/entity/counterparty`,
      token,
      body,
    );
    if (response.status === 412) {
      // Duplicate phone (MoySklad's own check normalizes): recoverable —
      // the sync service re-searches and links the existing counterparty.
      throw new MoyskladCounterpartyConflictError(await response.text());
    }
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад отклонил создание контрагента: HTTP ${response.status}`,
      );
    }
    return JSON.parse(await response.text()) as MsCounterparty;
  }

  /** Updates counterparty fields (e.g. bonusProgram on an existing row). */
  async patchCounterparty(
    slug: string,
    id: string,
    data: Record<string, unknown>,
  ): Promise<MsCounterparty> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetryBody(
      `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${id}`,
      token,
      'PUT',
      data,
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад отклонил обновление контрагента: HTTP ${response.status}`,
      );
    }
    return JSON.parse(await response.text()) as MsCounterparty;
  }

  /**
   * Writes the Loya balance into counterparty.bonusPoints (ADR 0026) so the
   * МойСклад касса displays it. KNOWN DEAD END: MoySklad silently IGNORES the
   * field — 200 never persists (verified for participants and non-participants
   * alike, 16.12.2026). Also no bulk form exists (1012). Kept for the record;
   * the working display mode is updateCounterpartyName.
   */
  async updateCounterpartyBalance(
    slug: string,
    id: string,
    bonusPoints: number,
  ): Promise<void> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetryBody(
      `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${id}`,
      token,
      'PUT',
      { bonusPoints },
      true,
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад отклонил обновление баланса контрагента: HTTP ${response.status}`,
      );
    }
  }

  /**
   * Balance display mode (ADR 0026): the balance travels in the counterparty
   * NAME — «Иванов Иван · 745 б.» — the only API-writable field the МойСклад
   * касса shows to the cashier at customer entry. `name` must already carry
   * the base name with the suffix applied (the push service builds it).
   */
  async updateCounterpartyName(
    slug: string,
    id: string,
    name: string,
  ): Promise<void> {
    const token = moyskladToken(slug);
    const response = await this.fetchWithRetryBody(
      `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${id}`,
      token,
      'PUT',
      { name },
      true,
    );
    if (!response.ok) {
      throw new ServiceUnavailableException(
        `МойСклад отклонил переименование контрагента: HTTP ${response.status}`,
      );
    }
  }

  /** Walks the account's stores (склады — retail points of the network). */
  async *stores(slug: string): AsyncGenerator<MsStore> {
    const token = moyskladToken(slug);
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/store` +
        `?limit=${limit}&offset=${offset}`;
      const response = await this.fetchWithRetry(url, {
        Authorization: `Bearer ${token}`,
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(
          `МойСклад API вернул HTTP ${response.status}`,
        );
      }
      const body = JSON.parse(await response.text()) as { rows?: MsStore[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) yield row;
      if (rows.length < limit) break;
    }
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
  ): Promise<{
    registered: number;
    skipped: number;
    webhooks: MsWebhookRow[];
  }> {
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
      throw new ServiceUnavailableException(
        `МойСклад API вернул HTTP ${response.status}`,
      );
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
      throw new ServiceUnavailableException(
        `МойСклад API вернул HTTP ${response.status}`,
      );
    }
  }

  /** POST with a JSON body (the shared FetchLike takes no body argument). */
  private async fetchWithRateLimitRetryPost(
    url: string,
    token: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const rateLimitDelaysMs = [15_000, 30_000, 60_000];
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetchWithRetryPost(url, token, body);
      if (response.status !== 429 || attempt >= rateLimitDelaysMs.length) {
        return response;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, rateLimitDelaysMs[attempt]),
      );
    }
  }

  /** POST with a JSON body (the shared FetchLike takes no body argument). */
  private async fetchWithRetryPost(
    url: string,
    token: string,
    body: unknown,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    return this.fetchWithRetryBody(url, token, 'POST', body);
  }

  private async fetchWithRetryDelete(
    url: string,
    token: string,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    return this.fetchWithRetryBody(url, token, 'DELETE', undefined);
  }

  private async fetchWithRetryBody(
    url: string,
    token: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body: unknown,
    retryHttp = false,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const delaysMs = [1_000, 4_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (
          retryHttp &&
          (response.status === 429 || response.status >= 500) &&
          attempt < delaysMs.length
        ) {
          await new Promise((resolve) =>
            setTimeout(resolve, delaysMs[attempt]),
          );
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (attempt < delaysMs.length) {
          await new Promise((resolve) =>
            setTimeout(resolve, delaysMs[attempt]),
          );
        }
      }
    }
    throw new ServiceUnavailableException(
      `МойСклад API недоступен: ${lastError instanceof Error ? lastError.message : 'network error'}`,
    );
  }
}
