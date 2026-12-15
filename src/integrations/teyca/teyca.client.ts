import { Inject, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";

/** Substitute-able HTTP entry point (e2e tests override it). */
export const TEYCA_FETCH = Symbol("TEYCA_FETCH");
export type TeycaFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export interface TeycaPass {
  userId: string;
  /** Current bonus balance; zero is only a placeholder when invalidBonus is true. */
  bonus: number;
  /** Invalid source values are quarantined by the sync, never coerced to zero. */
  invalidBonus?: boolean;
  phone: string;
  firstName: string | null;
  lastName: string | null;
  middleName: string | null;
  birthDate: string | null;
}

interface TokenRecord {
  identifier?: string;
  status?: boolean;
  token?: string;
}

/** «09.03.1999» → «1999-03-09»; мусор → null. */
function parseBirthDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value.trim());
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

/** Strict integer points accepted by PostgreSQL integer; no prefix parsing or clamping. */
function parseBonus(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value <= 2_147_483_647
      ? value
      : null;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed <= 2_147_483_647 ? parsed : null;
}

/**
 * Teyca JSON API client (api.teyca.ru) — the same integration the ProHook
 * website uses, with its own instance identifier so Teyca does not block
 * the token as a duplicate session. Read-only: passes search/list.
 */
@Injectable()
export class TeycaClient {
  private readonly logger = new Logger(TeycaClient.name);
  private cachedToken: string | null = null;

  constructor(@Inject(TEYCA_FETCH) private readonly fetchImpl: TeycaFetch) {}

  private apiKey(): string | undefined {
    return process.env.TEYCA_API_KEY_PROHOOK?.trim() || undefined;
  }

  private identifier(): string {
    return process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK?.trim() || "loyalty-prohook";
  }

  get configured(): boolean {
    return Boolean(this.apiKey());
  }

  private async call(
    path: string,
    init?: { method?: string; body?: string },
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const key = this.apiKey();
    if (!key) throw new ServiceUnavailableException("Teyca API key is not configured");
    const delaysMs = [2_000, 8_000, 30_000];
    let lastStatus = 0;
    let lastText = "";
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetchImpl(`https://api.teyca.ru${path}`, {
        method: init?.method ?? "GET",
        headers: {
          Authorization: key,
          ...(init?.body ? { "Content-Type": "application/json" } : {}),
        },
        body: init?.body,
      }).catch((error: unknown) => {
        this.logger.warn(
          `teyca ${path.split("?")[0]}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      if (response) {
        lastStatus = response.status;
        lastText = await response.text().catch(() => "");
        if (response.ok) {
          try {
            return { status: response.status, json: JSON.parse(lastText) as Record<string, unknown> };
          } catch {
            throw new ServiceUnavailableException("Teyca API вернул не-JSON ответ");
          }
        }
        // 401 — токен экземпляра отозван/заменён: сбросим и перезапросим.
        if (response.status === 401) this.cachedToken = null;
      }
      if (attempt >= delaysMs.length) break;
      await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
    }
    throw new ServiceUnavailableException(
      `Teyca API недоступен: HTTP ${lastStatus} ${lastText.slice(0, 120)}`,
    );
  }

  /** Токен экземпляра: свой из списка, иначе создаём (идемпотентно по identifier). */
  async token(): Promise<string> {
    if (this.cachedToken) return this.cachedToken;
    const list = await this.call("/v1/authorization");
    const tokens: TokenRecord[] = Array.isArray(list.json.tokens)
      ? (list.json.tokens as TokenRecord[])
      : [];
    const mine = tokens.find(
      (entry) => entry.identifier === this.identifier() && entry.status !== false && entry.token,
    );
    if (mine?.token) {
      this.cachedToken = mine.token;
      return mine.token;
    }
    const created = await this.call("/v1/authorization", {
      method: "POST",
      body: JSON.stringify({ identifier: this.identifier() }),
    });
    const createdList: TokenRecord[] = Array.isArray(created.json.authorization)
      ? (created.json.authorization as TokenRecord[])
      : created.json.token
        ? [created.json as TokenRecord]
        : [];
    const token = createdList.find((entry) => entry.token)?.token;
    if (!token) throw new ServiceUnavailableException("Teyca не вернул токен экземпляра");
    this.cachedToken = token;
    return token;
  }

  /** Одна страница списка карт (limit ≤ 100 на практике). */
  async passesPage(
    limit: number,
    offset: number,
  ): Promise<{ size: number; passes: TeycaPass[] }> {
    const token = await this.token();
    const response = await this.call(
      `/v1/${token}/passes?limit=${limit}&offset=${offset}`,
    );
    const raw = Array.isArray(response.json.passes) ? response.json.passes : [];
    const passes: TeycaPass[] = [];
    for (const entry of raw as Record<string, unknown>[]) {
      const userId = entry.user_id;
      if (typeof userId !== "number" && typeof userId !== "string") continue;
      const phone = typeof entry.phone === "string" ? entry.phone.trim() : "";
      const bonus = parseBonus(entry.bonus);
      passes.push({
        userId: String(userId).trim(),
        bonus: bonus ?? 0,
        invalidBonus: bonus === null,
        phone,
        firstName: typeof entry.first_name === "string" && entry.first_name ? entry.first_name.trim() : null,
        lastName: typeof entry.last_name === "string" && entry.last_name ? entry.last_name.trim() : null,
        middleName: typeof entry.pat_name === "string" && entry.pat_name ? entry.pat_name.trim() : null,
        birthDate: parseBirthDate(entry.birthday),
      });
    }
    const meta = response.json.meta as { size?: number } | undefined;
    return { size: typeof meta?.size === "number" ? meta.size : passes.length, passes };
  }
}
