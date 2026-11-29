import { afterEach, describe, expect, it } from "vitest";
import { telegramApiTarget } from "./telegram-transport.js";

describe("telegramApiTarget", () => {
  const original = process.env.TELEGRAM_API_URL;

  afterEach(() => {
    if (original === undefined) delete process.env.TELEGRAM_API_URL;
    else process.env.TELEGRAM_API_URL = original;
  });

  it("returns null when unset or blank", () => {
    delete process.env.TELEGRAM_API_URL;
    expect(telegramApiTarget()).toBeNull();
    process.env.TELEGRAM_API_URL = "   ";
    expect(telegramApiTarget()).toBeNull();
  });

  it("parses a tunnel endpoint", () => {
    process.env.TELEGRAM_API_URL = "https://127.0.0.1:9443";
    expect(telegramApiTarget()).toMatchObject({
      protocol: "https:",
      hostname: "127.0.0.1",
      port: "9443",
    });
  });

  it("rejects non-https and garbage", () => {
    process.env.TELEGRAM_API_URL = "http://127.0.0.1:9443";
    expect(telegramApiTarget()).toBeNull();
    process.env.TELEGRAM_API_URL = "not a url";
    expect(telegramApiTarget()).toBeNull();
  });
});
