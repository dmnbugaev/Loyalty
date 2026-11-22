import { Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";

/** Injectable fetch so tests can stub the MoySklad API. */
export const MOYSKLAD_FETCH = Symbol("MOYSKLAD_FETCH");
export type FetchLike = (
  url: string,
  init?: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

interface MsCounterparty {
  id: string;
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
  /** "Минимальная цена" — kopecks as a fixed-point number. */
  minPrice?: { value?: number } | null;
  salePrices?: { value?: number }[];
  archived?: boolean;
}

export interface MsSaleDocument {
  id: string;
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
  minPriceMinor: number | null;
  salePriceMinor: number | null;
} {
  return {
    externalId: row.id,
    name: row.name ?? row.id,
    article: row.article?.trim() || null,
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
 * Reads counterparties with bonus points from MoySklad JSON API (remap 1.2).
 * Bunker keeps balances in counterparty.bonusPoints (see the audit, §4.2).
 */
@Injectable()
export class MoySkladClient {
  constructor(@Inject(MOYSKLAD_FETCH) private readonly fetchImpl: FetchLike) {}

  /**
   * One request with network retries — the egress to MoySklad is flaky on
   * long pagination runs, and a dropped socket must not kill a whole sync
   * (ProHook's 7k+ products take minutes to walk).
   */
  private async fetchWithRetry(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const delaysMs = [1_000, 4_000, 16_000];
    let lastError: unknown;
    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
      try {
        return await this.fetchImpl(url, { headers });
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
      const url =
        `https://api.moysklad.ru/api/remap/1.2/entity/counterparty` +
        `?limit=${limit}&offset=${offset}` +
        `&filter=bonusProgram!=""`;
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

  /** Reads one counterparty by id (webhook follow-up pull). */
  async counterpartyById(slug: string, id: string): Promise<MsCounterparty | null> {
    return this.getById<MsCounterparty>(slug, "counterparty", id);
  }

  /** Reads one product by id (webhook follow-up pull). */
  async productById(slug: string, id: string): Promise<MsProduct | null> {
    return this.getById<MsProduct>(slug, "product", id);
  }

  /** Reads one sales document by id; entity is "demand" or "retaildemand". */
  async saleDocumentById(
    slug: string,
    entity: "demand" | "retaildemand",
    id: string,
  ): Promise<MsSaleDocument | null> {
    return this.getById<MsSaleDocument>(slug, entity, id);
  }

  private async getById<T>(slug: string, entity: string, id: string): Promise<T | null> {
    const token = moyskladToken(slug);
    const url = `https://api.moysklad.ru/api/remap/1.2/entity/${entity}/${id}`;
    const response = await this.fetchWithRetry(url, { Authorization: `Bearer ${token}` });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
    }
    return JSON.parse(await response.text()) as T;
  }
}
