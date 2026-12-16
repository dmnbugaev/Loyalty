import { describe, expect, it } from "vitest";
import {
  makeVoiceCall,
  type ExolveFetchLike,
} from "./exolve-transport.js";
import { spokenOtpText } from "./senders.js";

const CREDENTIALS = { apiKey: "key", sourceNumber: "74951234567" };
const SETTINGS = { voice: 1, speed: 1 };

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(body),
});
const err = (status: number, body = "error") => ({
  ok: false,
  status,
  text: async () => body,
});

function captureFetch(response: ReturnType<typeof ok> | ReturnType<typeof err>) {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: ExolveFetchLike = (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return Promise.resolve(response);
  };
  return { requests, fetchImpl };
}

describe("makeVoiceCall", () => {
  it("posts the TTS payload and returns the call id", async () => {
    const { requests, fetchImpl } = captureFetch(ok({ call_id: "cal123" }));
    const result = await makeVoiceCall(fetchImpl, CREDENTIALS, SETTINGS, {
      destination: "79001112233",
      text: "Ваш код: 1, 2, 3",
    });
    expect(result).toEqual({ callId: "cal123" });
    expect(requests[0].url).toBe("https://api.exolve.ru/call/v1/MakeVoiceMessage");
    expect(requests[0].body).toMatchObject({
      source: "74951234567",
      destination: "79001112233",
      tts: { text: "Ваш код: 1, 2, 3", voice: 1, lang: 1, speed: 1, emotion: 1 },
    });
  });

  it("throws with the HTTP status when Exolve answers non-2xx", async () => {
    const { fetchImpl } = captureFetch(err(400, "Validation error"));
    await expect(
      makeVoiceCall(fetchImpl, CREDENTIALS, SETTINGS, {
        destination: "79001112233",
        text: "x",
      }),
    ).rejects.toThrow("HTTP 400 Validation error");
  });

  it("throws when the response has no call_id", async () => {
    const { fetchImpl } = captureFetch(ok({}));
    await expect(
      makeVoiceCall(fetchImpl, CREDENTIALS, SETTINGS, {
        destination: "79001112233",
        text: "x",
      }),
    ).rejects.toThrow("no call_id");
  });

  it("throws on network errors", async () => {
    const fetchImpl: ExolveFetchLike = () =>
      Promise.reject(new Error("boom"));
    await expect(
      makeVoiceCall(fetchImpl, CREDENTIALS, SETTINGS, {
        destination: "79001112233",
        text: "x",
      }),
    ).rejects.toThrow("Exolve call failed: boom");
  });

  it("fails fast when the channel is not configured", async () => {
    const { fetchImpl, requests } = captureFetch(ok({ call_id: "x" }));
    await expect(
      makeVoiceCall(fetchImpl, { apiKey: "", sourceNumber: "" }, SETTINGS, {
        destination: "79001112233",
        text: "x",
      }),
    ).rejects.toThrow("not configured");
    expect(requests).toHaveLength(0);
  });
});

describe("spokenOtpText", () => {
  const base = {
    tenantSlug: "prohook",
    tenantName: "ProHook",
    channel: "voice" as const,
    phone: "79001112233",
    ttlSeconds: 180,
  };

  it("splits the code into digits and repeats it twice", () => {
    const text = spokenOtpText({ ...base, code: "123456", context: { kind: "registration" } });
    expect(text).toContain("Регистрация в программе лояльности ProHook.");
    expect(text).toContain("Ваш код: 1, 2, 3, 4, 5, 6.");
    const repeats = text.split("Повторяю: 1, 2, 3, 4, 5, 6");
    expect(repeats).toHaveLength(2);
  });

  it("mentions the redemption points for the redemption context", () => {
    const text = spokenOtpText({
      ...base,
      code: "654321",
      context: { kind: "redemption", pointsRequested: 30 },
    });
    expect(text).toContain("списание 30 баллов");
    expect(text).toContain("Ваш код: 6, 5, 4, 3, 2, 1");
  });
});
