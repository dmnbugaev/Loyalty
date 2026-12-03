import { afterEach, describe, expect, it } from "vitest";
import { pollTenantsFilter } from "./moysklad-poller.service.js";

describe("pollTenantsFilter", () => {
  afterEach(() => {
    delete process.env.MOYSKLAD_POLL_TENANTS;
  });

  it("returns null when unset or blank — poll every active network", () => {
    delete process.env.MOYSKLAD_POLL_TENANTS;
    expect(pollTenantsFilter()).toBeNull();
    process.env.MOYSKLAD_POLL_TENANTS = "   ";
    expect(pollTenantsFilter()).toBeNull();
  });

  it("parses a comma-separated slug list, trimming and lowercasing", () => {
    process.env.MOYSKLAD_POLL_TENANTS = " Bunker , prohook ,, ";
    expect(pollTenantsFilter()).toEqual(new Set(["bunker", "prohook"]));
  });

  it("keeps an explicit empty set (poll nothing) — a visible choice", () => {
    process.env.MOYSKLAD_POLL_TENANTS = ",";
    expect(pollTenantsFilter()).toEqual(new Set());
  });
});
