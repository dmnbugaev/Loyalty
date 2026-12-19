/**
 * Pure points math. Integer-only: kopecks in, integer points out
 * (ADR 0005 — no floating point anywhere near balances).
 */

/** Business guardrail: the program cashback may never exceed 30%. */
export const MAX_CASHBACK_PERCENT = 30;

/** Business guardrail: at most 5000 points may be burned per single receipt. */
export const MAX_REDEMPTION_POINTS_PER_CHECK = 5000;

export interface AccrualParams {
  ruleType: 'accrual_percent';
  /** Percent of the purchase amount, integer 0..100. */
  percent: number;
  /** 'floor' by default. */
  rounding?: 'floor' | 'round' | 'ceil';
  /** Optional cap per single accrual. */
  maxPointsPerPurchase?: number;
}

export interface RedemptionCapParams {
  ruleType: 'redemption_cap';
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
  ruleType: 'tiered_cashback';
  /** Percent at zero monthly spend, integer 0..100 (Loya default: 3). */
  basePercent: number;
  /** Spend that grants +stepPercent, kopecks (Loya default: 3000 ₽ = 300000). */
  stepMinor: number;
  /** Percent added per full step, integer >= 1. */
  stepPercent: number;
  /** Optional total percent cap. */
  maxPercent?: number;
  /** 'floor' by default. */
  rounding?: 'floor' | 'round' | 'ceil';
  /** Optional cap per single accrual. */
  maxPointsPerPurchase?: number;
  /** Tiers ordered by threshold ascending; the first one must be 0. */
  tiers: TierDefinition[];
}

export interface WelcomeBonusParams {
  ruleType: 'welcome_bonus';
  /** Points granted once when a member is created manually, integer >= 1. */
  points: number;
}

/** Promotion rule granting a fixed number of points per qualifying receipt (ADR 0023). */
export interface AccrualFixedParams {
  ruleType: 'accrual_fixed';
  /** Points granted, integer 1..1_000_000. */
  points: number;
  /** Lot lifetime override in days (e.g. 90); default is the global lot policy. */
  expiresAfterDays?: number;
}

export type LoyaltyRuleParameters =
  | AccrualParams
  | AccrualFixedParams
  | RedemptionCapParams
  | TieredCashbackParams
  | WelcomeBonusParams;

export class InvalidRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRuleError';
  }
}

export function isValidAccrualParams(params: AccrualParams): boolean {
  const percent = params?.percent;
  const cap = params?.maxPointsPerPurchase;
  return (
    typeof percent === 'number' &&
    Number.isInteger(percent) &&
    percent >= 0 &&
    percent <= 100 &&
    (params.rounding === undefined ||
      ['floor', 'round', 'ceil'].includes(params.rounding)) &&
    (cap === undefined ||
      (typeof cap === 'number' && Number.isInteger(cap) && cap >= 0))
  );
}

export function isValidAccrualFixedParams(
  params: AccrualFixedParams,
): boolean {
  const points = params?.points;
  const expiresAfterDays = params?.expiresAfterDays;
  return (
    typeof points === 'number' &&
    Number.isInteger(points) &&
    points >= 1 &&
    points <= 1_000_000 &&
    (expiresAfterDays === undefined ||
      (typeof expiresAfterDays === 'number' &&
        Number.isInteger(expiresAfterDays) &&
        expiresAfterDays >= 1))
  );
}

export function computeAccrualPoints(
  amountMinor: bigint | number,
  params: AccrualParams,
): number {
  const amount =
    typeof amountMinor === 'bigint' ? amountMinor : BigInt(amountMinor);
  if (!isValidAccrualParams(params)) {
    throw new InvalidRuleError(
      `Invalid accrual percent or parameters: ${String(params?.percent)}`,
    );
  }
  // points = amount_minor * percent / 100 / 100 — pure integer math in bigint.
  const percent = BigInt(params.percent);
  const numerator = amount * percent; // in kopeck-percent
  const hundredths = numerator / 100n; // now in kopeck-percent/100
  let points: bigint;
  switch (params.rounding ?? 'floor') {
    case 'ceil':
      points = (hundredths + 99n) / 100n;
      break;
    case 'round':
      points = (hundredths + 50n) / 100n;
      break;
    case 'floor':
    default:
      points = hundredths / 100n;
      break;
  }
  if (
    params.maxPointsPerPurchase !== undefined &&
    params.maxPointsPerPurchase >= 0
  ) {
    const cap = BigInt(params.maxPointsPerPurchase);
    if (points > cap) points = cap;
  }
  return Number(points); // points fit well within safe integer range
}

export type RedemptionLimitViolation =
  | 'over_purchase_share'
  | 'over_purchase_cap'
  | 'over_balance'
  | 'over_hard_cap'
  | 'below_min_price';

/** A basket line as entered by the cashier for a redemption. */
export interface BasketLine {
  /** moysklad_products.id */
  productId: string;
  qty: number;
  /** Actual selling price per unit in this sale, kopecks. */
  unitPriceMinor: number;
}

/**
 * Maximum points a basket may absorb without any line dropping below its
 * minimum price (ADR 0008): Σ floor(max(0, price − minPrice) × qty / 100) —
 * points, not kopecks (1 point = 1 ₽ = 100 kopecks, ADR 0005). Lines with
 * no minimum price known contribute nothing — they cannot be discounted.
 */
export function minPriceCapPoints(
  basket: BasketLine[],
  minPrices: Map<string, number | null>,
): number {
  let cap = 0;
  for (const line of basket) {
    const minPrice = minPrices.get(line.productId);
    if (minPrice === undefined || minPrice === null) continue;
    const headroomMinor = line.unitPriceMinor - minPrice;
    if (headroomMinor > 0) cap += Math.floor((headroomMinor * line.qty) / 100);
  }
  return cap;
}

/**
 * Validates requested points against redemption caps and the current balance.
 * Returns the first violated constraint or null when the redemption is allowed.
 */
export function checkRedemptionLimits(input: {
  pointsRequested: number;
  purchaseAmountMinor: bigint | number;
  balance: number;
  params?: RedemptionCapParams;
  /** Minimum-price cap precomputed for the basket, when a basket was given. */
  minPriceCap?: number | null;
}): RedemptionLimitViolation | null {
  const { pointsRequested, balance } = input;
  if (pointsRequested > balance) return 'over_balance';
  // System-wide ceiling — holds regardless of the configured redemption rule.
  if (pointsRequested > MAX_REDEMPTION_POINTS_PER_CHECK) return 'over_hard_cap';
  if (input.minPriceCap !== undefined && input.minPriceCap !== null) {
    if (pointsRequested > input.minPriceCap) return 'below_min_price';
  }
  const params = input.params;
  if (!params) return null;

  if (params.maxPercentOfPurchase !== undefined) {
    const amount =
      typeof input.purchaseAmountMinor === 'bigint'
        ? input.purchaseAmountMinor
        : BigInt(input.purchaseAmountMinor);
    const maxPoints =
      (amount * BigInt(params.maxPercentOfPurchase)) / 100n / 100n;
    if (BigInt(pointsRequested) > maxPoints) return 'over_purchase_share';
  }
  if (
    params.maxPointsPerPurchase !== undefined &&
    pointsRequested > params.maxPointsPerPurchase
  ) {
    return 'over_purchase_cap';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Tiered cashback (Loya: 3% base + 1% per 3000 ₽ monthly spend)        */
/* ------------------------------------------------------------------ */

/**
 * Personal cashback percent for a calendar month: basePercent plus
 * stepPercent per full step of the money-paid spend. Integer math only,
 * capped by the system-wide MAX_CASHBACK_PERCENT ceiling.
 */
export function computeCashbackPercent(
  spendMinor: bigint | number,
  params: TieredCashbackParams,
): number {
  const spend =
    typeof spendMinor === 'bigint'
      ? spendMinor
      : BigInt(Math.max(0, spendMinor));
  const step = BigInt(Math.max(1, params.stepMinor));
  const steps = spend / step; // full steps only
  let percent = params.basePercent + Number(steps) * params.stepPercent;
  if (params.maxPercent !== undefined)
    percent = Math.min(percent, params.maxPercent);
  return clampCashbackPercent(percent);
}

/** Applies the system-wide cashback ceiling to any configured percent. */
export function clampCashbackPercent(percent: number): number {
  return Math.max(0, Math.min(MAX_CASHBACK_PERCENT, percent));
}

/** Highest tier whose threshold the monthly spend has reached. */
export function tierFromSpend(
  spendMinor: bigint | number,
  tiers: TierDefinition[],
): TierDefinition | null {
  if (tiers.length === 0) return null;
  const spend =
    typeof spendMinor === 'bigint'
      ? spendMinor
      : BigInt(Math.max(0, spendMinor));
  let current: TierDefinition | null = null;
  for (const tier of tiers) {
    if (spend >= BigInt(Math.max(0, tier.thresholdMinor))) current = tier;
    else break;
  }
  return current;
}

/**
 * Progress (0..1) towards the next +stepPercent, for the client-facing
 * progress bar. Null when the percent is already capped (by the rule's
 * maxPercent or the system-wide ceiling) — nothing to grow to.
 */
export function cashbackStepProgress(
  spendMinor: bigint | number,
  params: TieredCashbackParams,
): number | null {
  const spend =
    typeof spendMinor === 'bigint'
      ? spendMinor
      : BigInt(Math.max(0, spendMinor));
  const step = BigInt(Math.max(1, params.stepMinor));
  const percent = computeCashbackPercent(spend, params);
  if (
    (params.maxPercent !== undefined && percent >= params.maxPercent) ||
    percent >= MAX_CASHBACK_PERCENT
  ) {
    return null;
  }
  const inStep = spend % step;
  return Number((inStep * 10_000n) / step) / 10_000;
}
