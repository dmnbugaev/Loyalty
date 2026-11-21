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
      const response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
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
      const response = await this.fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) {
        throw new ServiceUnavailableException(`МойСклад API вернул HTTP ${response.status}`);
      }
      const body = JSON.parse(await response.text()) as { rows?: MsProduct[] };
      const rows = body.rows ?? [];
      if (rows.length === 0) break;
      for (const row of rows) {
        yield {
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
          raw: row as unknown as Record<string, unknown>,
        };
      }
      if (rows.length < limit) break;
    }
  }
}
