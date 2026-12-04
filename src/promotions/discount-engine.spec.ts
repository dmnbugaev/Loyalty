import { describe, expect, it } from "vitest";
import {
  stackDiscountPercent,
  targetPositionPriceMinor,
} from "./discount-engine.js";

describe("stackDiscountPercent", () => {
  it("sums percents of stacked promotions", () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 10 } },
        { ruleParameters: { percent: 6 } },
      ]),
    ).toBe(16);
  });

  it("caps the sum at 100%", () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 70 } },
        { ruleParameters: { percent: 60 } },
      ]),
    ).toBe(100);
  });

  it("ignores missing or invalid parameters", () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: {} },
        { ruleParameters: { percent: -5 } },
        { ruleParameters: null },
      ]),
    ).toBe(0);
  });
});

describe("targetPositionPriceMinor", () => {
  it("discounts the base price", () => {
    // 100 000 kopecks (1000₽) at 10% → 90 000.
    expect(targetPositionPriceMinor(100_000, 100_000, null, 10)).toBe(90_000);
  });

  it("floors the kopecks", () => {
    // 999 × 90% = 899.1 → floor 899.
    expect(targetPositionPriceMinor(999, 999, null, 10)).toBe(899);
  });

  it("never raises a deeper manual discount", () => {
    // Cashier already discounted to 80 000; promotion 10% wants 90 000.
    expect(targetPositionPriceMinor(100_000, 80_000, null, 10)).toBeNull();
  });

  it("recomputes when the current price is higher than the target", () => {
    expect(targetPositionPriceMinor(100_000, 100_000, null, 10)).toBe(90_000);
  });

  it("clamps to the product minimum price (ADR 0008 floor)", () => {
    // 10% of 100 000 = 90 000, but the minimum price is 95 000.
    expect(targetPositionPriceMinor(100_000, 100_000, 95_000, 10)).toBe(95_000);
  });

  it("deepens a manual discount up to the minimum price floor", () => {
    // Cashier discounted to 97 000 (3%); promotion 10% wants 90 000 but the
    // floor is 95 000 — the deepest legal price wins over the manual one.
    expect(targetPositionPriceMinor(100_000, 97_000, 95_000, 10)).toBe(95_000);
  });

  it("skips zero and negative prices", () => {
    expect(targetPositionPriceMinor(0, 0, null, 10)).toBeNull();
    expect(targetPositionPriceMinor(-100, -100, null, 10)).toBeNull();
  });
});
