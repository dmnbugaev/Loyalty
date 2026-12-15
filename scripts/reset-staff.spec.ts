import { describe, expect, it } from "vitest";
import { buildStaffPlan, generatePassword } from "./reset-staff.mjs";

const tenants = [
  { id: "tenant-prohook", slug: "prohook" },
  { id: "tenant-bunker", slug: "bunker" },
];
const stores = [
  { id: "ph-main", tenantId: "tenant-prohook", tenantSlug: "prohook", name: "Главный" },
  { id: "ph-kursky", tenantId: "tenant-prohook", tenantSlug: "prohook", name: "Курский" },
  { id: "ph-north", tenantId: "tenant-prohook", tenantSlug: "prohook", name: "Северный" },
  { id: "bunker-main", tenantId: "tenant-bunker", tenantSlug: "bunker", name: "Главный" },
];

describe("buildStaffPlan", () => {
  it("builds exactly 57 accounts with the requested role counts", () => {
    const plan = buildStaffPlan(tenants, stores);
    expect(plan).toHaveLength(57);
    for (const [slug, cashierCount] of [["prohook", 31], ["bunker", 18]] as const) {
      const network = plan.filter((employee) => employee.tenantSlug === slug);
      expect(network).toHaveLength(cashierCount + 4);
      expect(network.filter((employee) => employee.role === "cashier")).toHaveLength(cashierCount);
      for (const role of ["tenant_admin", "director", "marketer", "smm"]) {
        expect(network.filter((employee) => employee.role === role)).toHaveLength(1);
      }
    }
    expect(new Set(plan.map((employee) => employee.login)).size).toBe(57);
  });

  it("assigns each cashier exactly one explicit store", () => {
    const plan = buildStaffPlan(tenants, stores);
    const prohook = plan.filter((employee) => employee.tenantSlug === "prohook" && employee.role === "cashier");
    const bunker = plan.filter((employee) => employee.tenantSlug === "bunker" && employee.role === "cashier");
    expect(prohook.slice(0, 11).every((employee) => employee.storeIds[0] === "ph-main")).toBe(true);
    expect(prohook.slice(11, 21).every((employee) => employee.storeIds[0] === "ph-kursky")).toBe(true);
    expect(prohook.slice(21).every((employee) => employee.storeIds[0] === "ph-north")).toBe(true);
    expect(bunker.every((employee) => employee.storeIds[0] === "bunker-main")).toBe(true);
    expect(plan.filter((employee) => employee.role === "cashier").every((employee) => employee.storeIds.length === 1)).toBe(true);
    expect(plan.filter((employee) => employee.role !== "cashier").every((employee) => employee.storeIds.length === 0)).toBe(true);
  });

  it("fails instead of silently assigning an unknown store", () => {
    expect(() => buildStaffPlan(tenants, stores.slice(1))).toThrow(/Главный/);
  });
});

describe("generatePassword", () => {
  it("generates long unique credentials", () => {
    const passwords = new Set(Array.from({ length: 57 }, () => generatePassword()));
    expect(passwords.size).toBe(57);
    for (const password of passwords) expect(password.length).toBeGreaterThanOrEqual(20);
  });
});
