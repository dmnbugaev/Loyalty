import { checkRedemptionLimits, computeAccrualPoints } from "./rules-engine.js";

describe("rules engine (pure math)", () => {
  it("5% of 1000 rubles is exactly 50 points (floor)", () => {
    expect(computeAccrualPoints(100_000n, { ruleType: "accrual_percent", percent: 5 })).toBe(50);
  });

  it("floor rounding drops fractional points", () => {
    // 5% of 999.99 ₽ = 49.9995 → 49
    expect(computeAccrualPoints(99_999n, { ruleType: "accrual_percent", percent: 5 })).toBe(49);
  });

  it("round and ceil modes behave", () => {
    // 5% of 1010 ₽ = 50.5 → round 51 (banker-free), ceil 51, floor 50
    expect(computeAccrualPoints(101_000n, { ruleType: "accrual_percent", percent: 5, rounding: "round" })).toBe(51);
    expect(computeAccrualPoints(101_000n, { ruleType: "accrual_percent", percent: 5, rounding: "ceil" })).toBe(51);
    expect(computeAccrualPoints(101_000n, { ruleType: "accrual_percent", percent: 5 })).toBe(50);
  });

  it("per-purchase cap clamps the result", () => {
    expect(
      computeAccrualPoints(1_000_000n, {
        ruleType: "accrual_percent",
        percent: 5,
        maxPointsPerPurchase: 100,
      }),
    ).toBe(100);
  });

  it("tiny purchases floor to zero", () => {
    expect(computeAccrualPoints(1_000n, { ruleType: "accrual_percent", percent: 5 })).toBe(0);
  });

  it("redemption share cap: 50% of 1000 ₽ allows at most 500 points", () => {
    expect(
      checkRedemptionLimits({
        pointsRequested: 500,
        purchaseAmountMinor: 100_000n,
        balance: 1000,
        params: { ruleType: "redemption_cap", maxPercentOfPurchase: 50 },
      }),
    ).toBeNull();
    expect(
      checkRedemptionLimits({
        pointsRequested: 501,
        purchaseAmountMinor: 100_000n,
        balance: 1000,
        params: { ruleType: "redemption_cap", maxPercentOfPurchase: 50 },
      }),
    ).toBe("over_purchase_share");
  });

  it("balance check runs even without caps", () => {
    expect(
      checkRedemptionLimits({ pointsRequested: 10, purchaseAmountMinor: 100_000n, balance: 9 }),
    ).toBe("over_balance");
  });
});
