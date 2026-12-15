import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceUnavailableException } from "@nestjs/common";
import {
  MoySkladClient,
  MoyskladCounterpartyConflictError,
  type FetchLike,
} from "./moysklad.client.js";

const SLUG = "testnet";
const PHONE = "79001112233";

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(body),
});
const rowsOf = (rows: unknown[]) => ok({ rows });
const err = (status: number, body = "error") => ({
  ok: false,
  status,
  text: async () => body,
});

function createClient() {
  const calls: string[] = [];
  let handler: (url: string) => ReturnType<FetchLike> = () =>
    Promise.resolve(rowsOf([]));
  const fetchImpl: FetchLike = (url) => {
    calls.push(decodeURIComponent(url));
    return handler(url);
  };
  const client = new MoySkladClient(fetchImpl);
  return {
    client,
    calls,
    respond: (fn: (url: string) => ReturnType<FetchLike>) => {
      handler = fn;
    },
  };
}

beforeEach(() => {
  process.env.MOYSKLAD_TOKEN_TESTNET = "token";
});

afterEach(() => {
  delete process.env.MOYSKLAD_TOKEN_TESTNET;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MoySkladClient.searchCounterpartyByPhone — filter variants", () => {
  it("tries normalized candidates in phone and actualMobilePhone: 79…, +79…, 89… and the 10-digit local form", async () => {
    const { client, calls } = createClient();
    const hit = await client.searchCounterpartyByPhone(SLUG, PHONE);
    expect(hit).toBeNull();
    const filters = calls
      .map((url) => /filter=(\S+)$/.exec(url)?.[1])
      .filter((f): f is string => Boolean(f));
    expect(filters).toEqual([
      `phone=${PHONE}`,
      `phone=+${PHONE}`,
      `phone=89001112233`,
      `phone=9001112233`,
      `actualMobilePhone=${PHONE}`,
      `actualMobilePhone=+${PHONE}`,
      `actualMobilePhone=89001112233`,
      `actualMobilePhone=9001112233`,
    ]);
  });

  it("finds a counterparty stored with the 8-prefixed phone field", async () => {
    const row = { id: "ms-8", phone: "89001112233" };
    const fetchImpl: FetchLike = (url) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes(`filter=phone=89001112233`)) {
        return Promise.resolve(rowsOf([row]));
      }
      return Promise.resolve(rowsOf([]));
    };
    const c = new MoySkladClient(fetchImpl);
    const hit = await c.searchCounterpartyByPhone(SLUG, PHONE);
    expect(hit?.id).toBe("ms-8");
  });

  it("finds a counterparty stored with the 10-digit local phone", async () => {
    const row = { id: "ms-10", phone: "9001112233" };
    const fetchImpl: FetchLike = (url) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes(`filter=phone=9001112233`)) {
        return Promise.resolve(rowsOf([row]));
      }
      return Promise.resolve(rowsOf([]));
    };
    const c = new MoySkladClient(fetchImpl);
    const hit = await c.searchCounterpartyByPhone(SLUG, PHONE);
    expect(hit?.id).toBe("ms-10");
  });

  it("finds a counterparty stored with the bare actualMobilePhone digits", async () => {
    const row = { id: "ms-bare", actualMobilePhone: PHONE };
    const fetchImpl: FetchLike = (url) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes(`filter=actualMobilePhone=${PHONE}`)) {
        return Promise.resolve(rowsOf([row]));
      }
      return Promise.resolve(rowsOf([]));
    };
    const c = new MoySkladClient(fetchImpl);
    const hit = await c.searchCounterpartyByPhone(SLUG, PHONE);
    expect(hit?.id).toBe("ms-bare");
  });
});

describe("MoySkladClient.searchAllCounterpartiesByPhone", () => {
  it("collects every match across variants, deduped by id, digits-normalized", async () => {
    const a = { id: "ms-a", actualMobilePhone: "89001112233" };
    const b = { id: "ms-b", phone: `+${PHONE}` };
    const foreign = { id: "ms-x", phone: "+79990001122" };
    const fetchImpl: FetchLike = (url) => {
      const decoded = decodeURIComponent(url);
      if (decoded.includes(`filter=phone=${PHONE}`))
        return Promise.resolve(rowsOf([]));
      if (decoded.includes(`filter=phone=+${PHONE}`))
        return Promise.resolve(rowsOf([b, foreign]));
      if (decoded.includes(`filter=actualMobilePhone=+${PHONE}`))
        return Promise.resolve(rowsOf([b])); // same row again — must dedupe
      if (decoded.includes(`filter=actualMobilePhone=${PHONE}`))
        return Promise.resolve(rowsOf([]));
      if (decoded.includes(`filter=actualMobilePhone=89001112233`))
        return Promise.resolve(rowsOf([a]));
      return Promise.resolve(rowsOf([]));
    };
    const client = new MoySkladClient(fetchImpl);
    const matches = await client.searchAllCounterpartiesByPhone(SLUG, PHONE);
    expect(matches.map((m) => m.id).sort()).toEqual(["ms-a", "ms-b"]);
  });
});

describe("MoySkladClient.counterparties — transient HTTP failures", () => {
  it("retries a temporary HTTP 502 and finishes the page walk", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(err(502, "bad gateway"))
      .mockResolvedValueOnce(rowsOf([{ id: "ms-1", phone: PHONE }]));
    const client = new MoySkladClient(fetchImpl);
    const pending = (async () => {
      const ids: string[] = [];
      for await (const row of client.counterparties(SLUG)) ids.push(row.msCounterpartyId);
      return ids;
    })();
    const assertion = expect(pending).resolves.toEqual(["ms-1"]);

    await vi.runAllTimersAsync();

    await assertion;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("MoySkladClient.createCounterparty — HTTP 412", () => {
  it("throws the dedicated conflict error on 412, not a generic one", async () => {
    const fetchImpl: FetchLike = () =>
      Promise.resolve(err(412, "phone already exists"));
    const client = new MoySkladClient(fetchImpl);
    const failure = await client
      .createCounterparty(SLUG, { name: "Тест", phone: PHONE })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MoyskladCounterpartyConflictError);
    expect((failure as Error).message).toContain("412");
  });

  it("backs off and retries a rate-limited create", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(err(429, "rate limited"))
      .mockResolvedValueOnce(ok({ id: "ms-created" }));
    const client = new MoySkladClient(fetchImpl);

    const pending = client.createCounterparty(SLUG, { name: "Тест", phone: PHONE });
    const assertion = expect(pending).resolves.toMatchObject({ id: "ms-created" });
    await vi.runAllTimersAsync();

    await assertion;
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps other HTTP failures as ServiceUnavailableException", async () => {
    const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(err(500, "internal"));
    const client = new MoySkladClient(fetchImpl);
    await expect(
      client.createCounterparty(SLUG, { name: "Тест", phone: PHONE }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
