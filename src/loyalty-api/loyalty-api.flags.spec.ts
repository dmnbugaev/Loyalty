import { afterEach, describe, expect, it } from "vitest";
import {
  isLoyaltyApiTenant,
  isLoyaltyDisabledTenant,
  isPartiallyCutOverTenant,
  loyaltyApiIntakeExcludedStores,
} from "./loyalty-api.flags.js";

const ENV_KEYS = [
  "LOYALTY_API_TENANTS",
  "LOYALTY_API_INTAKE_EXCLUDE_MS_STORE_IDS",
  "LOYALTY_DISABLED_TENANTS",
] as const;

function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

describe("loyalty API cutover flags", () => {
  it("parses the excluded store list, trimming and lowercasing entries", () => {
    withEnv({
      LOYALTY_API_TENANTS: "prohook",
      LOYALTY_API_INTAKE_EXCLUDE_MS_STORE_IDS:
        " DAF69365-DCDC-11F0-0A80-1670000FB2D6 ,  ",
    });
    expect(loyaltyApiIntakeExcludedStores()).toEqual(
      new Set(["daf69365-dcdc-11f0-0a80-1670000fb2d6"]),
    );
    expect(isPartiallyCutOverTenant("prohook")).toBe(true);
  });

  it("an empty exclusion list means the tenant-wide skip applies", () => {
    withEnv({ LOYALTY_API_TENANTS: "prohook" });
    expect(loyaltyApiIntakeExcludedStores().size).toBe(0);
    expect(isPartiallyCutOverTenant("prohook")).toBe(false);
    expect(isLoyaltyApiTenant("prohook")).toBe(true);
  });

  it("a non-cutover tenant is never partially cut over", () => {
    withEnv({
      LOYALTY_API_TENANTS: "prohook",
      LOYALTY_API_INTAKE_EXCLUDE_MS_STORE_IDS: "daf69365-dcdc-11f0-0a80-1670000fb2d6",
    });
    expect(isPartiallyCutOverTenant("bunker")).toBe(false);
    expect(isLoyaltyApiTenant("bunker")).toBe(false);
  });

  it("the kill switch matches only the listed slugs, case-insensitively", () => {
    withEnv({ LOYALTY_API_TENANTS: "", LOYALTY_DISABLED_TENANTS: " ProHook , bunker " });
    expect(isLoyaltyDisabledTenant("PROHOOK")).toBe(true);
    expect(isLoyaltyDisabledTenant("bunker")).toBe(true);
    expect(isLoyaltyDisabledTenant("other")).toBe(false);
  });

  it("an unset or empty kill switch leaves every tenant enabled", () => {
    withEnv({ LOYALTY_DISABLED_TENANTS: "" });
    expect(isLoyaltyDisabledTenant("prohook")).toBe(false);
    withEnv({});
    expect(isLoyaltyDisabledTenant("prohook")).toBe(false);
  });
});
