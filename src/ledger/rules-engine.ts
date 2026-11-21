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

export interface TierDefinition {
  /** Stable key, e.g. friend | insider | boss. */
  key: string;
  /** Display name (Russian by default). */
  name: string;
  /** Monthly money-paid spend threshold in kopecks; the first tier is 0. */
  thresholdMinor: number;
}

export interface TieredCashbackParams {
  ruleType: "tiered_cashback";
  /** Percent at zero monthly spend, integer 0..100 (Loya default: 3). */
  basePercent: number;
  /** Spend that grants +stepPercent, kopecks (Loya default: 3000 ₽ = 300000). */
  stepMinor: number;
  /** Percent added per full step, integer >= 1. */
  stepPercent: number;
  /** Optional total percent cap. */
  maxPercent?: number;
  /** 'floor' by default. */
  rounding?: "floor" | "round" | "ceil";
  /** Optional cap per single accrual. */
  maxPointsPerPurchase?: number;
  /** Tiers ordered by threshold ascending; the first one must be 0. */
  tiers: TierDefinition[];
}

export type LoyaltyRuleParameters = AccrualParams | RedemptionCapParams | TieredCashbackParams;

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

/* ------------------------------------------------------------------ */
/* Tiered cashback (Loya: 3% base + 1% per 3000 ₽ monthly spend)        */
/* ------------------------------------------------------------------ */

/**
 * Personal cashback percent for a calendar month: basePercent plus
 * stepPercent per full step of the money-paid spend. Integer math only.
 */
export function computeCashbackPercent(
  spendMinor: bigint | number,
  params: TieredCashbackParams,
): number {
  const spend = typeof spendMinor === "bigint" ? spendMinor : BigInt(Math.max(0, spendMinor));
  const step = BigInt(Math.max(1, params.stepMinor));
  const steps = spend / step; // full steps only
  let percent = params.basePercent + Number(steps) * params.stepPercent;
  if (params.maxPercent !== undefined) percent = Math.min(percent, params.maxPercent);
  return Math.max(0, Math.min(100, percent));
}

/** Highest tier whose threshold the monthly spend has reached. */
export function tierFromSpend(
  spendMinor: bigint | number,
  tiers: TierDefinition[],
): TierDefinition | null {
  if (tiers.length === 0) return null;
  const spend =
    typeof spendMinor === "bigint" ? spendMinor : BigInt(Math.max(0, spendMinor));
  let current: TierDefinition | null = null;
  for (const tier of tiers) {
    if (spend >= BigInt(Math.max(0, tier.thresholdMinor))) current = tier;
    else break;
  }
  return current;
}

/**
 * Progress (0..1) towards the next +stepPercent, for the client-facing
 * progress bar. Null when the percent is already capped — nothing to grow to.
 */
export function cashbackStepProgress(
  spendMinor: bigint | number,
  params: TieredCashbackParams,
): number | null {
  const spend = typeof spendMinor === "bigint" ? spendMinor : BigInt(Math.max(0, spendMinor));
  const step = BigInt(Math.max(1, params.stepMinor));
  if (
    params.maxPercent !== undefined &&
    computeCashbackPercent(spend, params) >= params.maxPercent
  ) {
    return null;
  }
  const inStep = spend % step;
  return Number((inStep * 10_000n) / step) / 10_000;
}
