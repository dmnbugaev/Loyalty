/**
 * Pure points math. Integer-only: kopecks in, integer points out
 * (ADR 0005 — no floating point anywhere near balances).
 */

export interface AccrualParams {
  ruleType: "accrual_percent";
  /** Percent of the purchase amount, integer 0..100. */
  percent: number;
  /** 'floor' by default. */
  rounding?: "floor" | "round" | "ceil";
  /** Optional cap per single accrual. */
  maxPointsPerPurchase?: number;
}

export interface RedemptionCapParams {
  ruleType: "redemption_cap";
  /** Max share of the purchase payable with points, percent 1..100. */
  maxPercentOfPurchase?: number;
  /** Optional absolute cap per single redemption. */
  maxPointsPerPurchase?: number;
}

export type LoyaltyRuleParameters = AccrualParams | RedemptionCapParams;

export function computeAccrualPoints(
  amountMinor: bigint | number,
  params: AccrualParams,
): number {
  const amount = typeof amountMinor === "bigint" ? amountMinor : BigInt(amountMinor);
  // points = amount_minor * percent / 100 / 100 — pure integer math in bigint.
  const percent = BigInt(Math.max(0, Math.min(100, params.percent)));
  const numerator = amount * percent; // in kopeck-percent
  const hundredths = numerator / 100n; // now in kopeck-percent/100
  let points: bigint;
  switch (params.rounding ?? "floor") {
    case "ceil":
      points = (hundredths + 99n) / 100n;
      break;
    case "round":
      points = (hundredths + 50n) / 100n;
      break;
    case "floor":
    default:
      points = hundredths / 100n;
      break;
  }
  if (params.maxPointsPerPurchase !== undefined && params.maxPointsPerPurchase >= 0) {
    const cap = BigInt(params.maxPointsPerPurchase);
    if (points > cap) points = cap;
  }
  return Number(points); // points fit well within safe integer range
}

export type RedemptionLimitViolation =
  | "over_purchase_share"
  | "over_purchase_cap"
  | "over_balance";

/**
 * Validates requested points against redemption caps and the current balance.
 * Returns the first violated constraint or null when the redemption is allowed.
 */
export function checkRedemptionLimits(input: {
  pointsRequested: number;
  purchaseAmountMinor: bigint | number;
  balance: number;
  params?: RedemptionCapParams;
}): RedemptionLimitViolation | null {
  const { pointsRequested, balance } = input;
  if (pointsRequested > balance) return "over_balance";
  const params = input.params;
  if (!params) return null;

  if (params.maxPercentOfPurchase !== undefined) {
    const amount =
      typeof input.purchaseAmountMinor === "bigint"
        ? input.purchaseAmountMinor
        : BigInt(input.purchaseAmountMinor);
    const maxPoints = (amount * BigInt(params.maxPercentOfPurchase)) / 100n / 100n;
    if (BigInt(pointsRequested) > maxPoints) return "over_purchase_share";
  }
  if (
    params.maxPointsPerPurchase !== undefined &&
    pointsRequested > params.maxPointsPerPurchase
  ) {
    return "over_purchase_cap";
  }
  return null;
}
