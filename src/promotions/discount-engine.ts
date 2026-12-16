/**
 * Price-discount promotions (ADR 0016, extended by ADR 0023, ADR 0027). While
 * accrual_percent promotions change how many points a sale earns, discount
 * promotions change what the customer pays: the MoySklad sale document gets
 * its positions discounted automatically when a member is punched in.
 *
 * Two rule kinds:
 *   discount_percent — percent, receipt-wide or scoped to target products
 *                      (targetExternalIds); receipt-wide percents stack by
 *                      summation (cap 100%), targeted percents apply to their
 *                      positions on top of the receipt-wide stack.
 *   discount_fixed   — fixed kopecks off each matching position (ADR 0023).
 *
 * Receipt-level conditions (products/daysOfWeek) and per-member limits gate
 * both kinds. Pure math here; the DB selection lives in selectActiveDiscount.
 *
 * Positions are discounted through the MoySklad `discount` percent field
 * (ADR 0027): the `discountedPrice` field documented by ADR 0016 is silently
 * dropped by the MoySklad API (PUT answers 200 and the value never persists —
 * verified experimentally 2026-12-16), so every target price is converted to
 * the position percent that yields it exactly.
 */

import { and, eq, inArray, isNull, lte, gte, or, sql } from 'drizzle-orm';
import { type Db } from '../database/database.module.js';
import {
  members,
  promotionApplications,
  promotionCombinations,
  promotions,
  promotionRules,
} from '../database/schema.js';
import {
  matchesReceiptConditions,
  parseConditions,
  parsePerMemberLimit,
  zonedWindowStart,
  type ReceiptItem,
} from './promotion-conditions.js';
import {
  selectStackablePromotions,
  type StackCandidate,
} from './promotion-combination.js';

/** Parameters of a promotion_rules row with ruleType "discount_percent". */
export interface DiscountPercentParams {
  /** Discount percent, integer 1..100. */
  percent: number;
  /**
   * Positions the percent applies to (ADR 0026/0028); omitted = the whole
   * receipt. A targeted percent never counts into the receipt-wide sum.
   */
  targetExternalIds?: string[];
}

/** Parameters of a promotion_rules row with ruleType "discount_fixed" (ADR 0023). */
export interface DiscountFixedParams {
  /** Kopecks off each matching position, integer 1..10_000_000. */
  amountMinor: number;
  /** Matched positions; omitted = every position of the receipt. */
  targetExternalIds?: string[];
}

export interface DiscountPromotionSelection {
  id: string;
  title: string;
  version: number;
  kind: 'percent' | 'fixed';
  /** Stacked percent contribution: receipt-wide (0 for fixed-kind promotions). */
  percent: number;
  /** Fixed kopecks per matching position (0 for percent-kind promotions). */
  amountMinor: number;
  /**
   * Position filter: null = the promotion applies receipt-wide (its percent
   * is already summed into DiscountSelection.percent); a list = the percent
   * (percent kind) or kopecks (fixed kind) apply to those products only.
   */
  targetExternalIds: string[] | null;
}

export interface RejectedDiscountPromotion {
  id: string;
  title: string;
  version: number;
  ruleParameters: unknown;
  reason: string;
}

export interface DiscountSelection {
  percent: number;
  promotions: DiscountPromotionSelection[];
  rejected: RejectedDiscountPromotion[];
}

export interface SelectDiscountArgs {
  /** Member the sale belongs to; null = anonymous (limits cannot be checked). */
  memberId?: string | null;
  /** Receipt lines reduced to product id + quantity; null = unknown. */
  items?: ReceiptItem[] | null;
}

export const DISCOUNT_PERCENT_MAX = 100;

/**
 * Kopecks a position is allowed to differ from its target without a patch:
 * MoySklad keeps 6 decimal digits of the discount percent, so its own price
 * rounding may differ from ours by a kopeck — repatching over that difference
 * would loop forever.
 */
export const PRICE_TOLERANCE_MINOR = 1;

/** Kopecks a position costs after the MoySklad discount percent. */
export function effectivePriceMinor(
  priceMinor: number,
  discountPercent: number,
): number {
  const capped = Math.min(Math.max(discountPercent, 0), DISCOUNT_PERCENT_MAX);
  return Math.round((priceMinor * (100 - capped)) / 100);
}

/**
 * The MoySklad position `discount` percent that turns the base price into
 * the target price, rounded to the 6 decimal digits the API keeps (kopeck-
 * exact for retail prices). Null for a zero/negative base price.
 */
export function discountPercentForTarget(
  priceMinor: number,
  targetMinor: number,
): number | null {
  if (priceMinor <= 0) return null;
  const clamped = Math.min(Math.max(targetMinor, 0), priceMinor);
  return Math.round(((priceMinor - clamped) / priceMinor) * 100 * 1e6) / 1e6;
}

export function validDiscountPercent(parameters: unknown): number | null {
  const percent = (parameters as DiscountPercentParams | null)?.percent;
  return typeof percent === 'number' &&
    Number.isInteger(percent) &&
    percent >= 1 &&
    percent <= 100
    ? percent
    : null;
}

/**
 * Full percent-params validation: percent 1..100 plus the optional position
 * targets. Targets must be non-empty strings; an empty array is a config
 * error (an always-false filter would silently disable the promotion).
 */
export function validDiscountPercentParams(
  parameters: unknown,
): DiscountPercentParams | null {
  const percent = validDiscountPercent(parameters);
  if (percent === null) return null;
  const targets = (parameters as DiscountPercentParams).targetExternalIds;
  if (
    targets !== undefined &&
    (!Array.isArray(targets) ||
      targets.length === 0 ||
      !targets.every((id) => typeof id === 'string' && id.length > 0))
  ) {
    return null;
  }
  return targets === undefined
    ? { percent }
    : { percent, targetExternalIds: targets };
}

export function validDiscountFixed(
  parameters: unknown,
): DiscountFixedParams | null {
  if (parameters === null || typeof parameters !== 'object') return null;
  const params = parameters as DiscountFixedParams;
  const amountMinor = params.amountMinor;
  if (
    typeof amountMinor !== 'number' ||
    !Number.isInteger(amountMinor) ||
    amountMinor < 1 ||
    amountMinor > 10_000_000
  ) {
    return null;
  }
  const targets = params.targetExternalIds;
  if (
    targets !== undefined &&
    (!Array.isArray(targets) ||
      targets.length === 0 ||
      !targets.every((id) => typeof id === 'string' && id.length > 0))
  ) {
    return null;
  }
  return targets === undefined
    ? { amountMinor }
    : { amountMinor, targetExternalIds: targets };
}

/**
 * Stacked RECEIPT-WIDE discount percent of the active promotions: only
 * percent promotions without position targets count here — a targeted
 * percent rides on the position (see positionPercentDiscount), counting it
 * here would discount the whole receipt. The sum may never exceed 100%
 * (same greedy selection as accrual promotions, ADR 0011/0016).
 */
export function stackDiscountPercent(
  stacked: { ruleParameters: unknown }[],
): number {
  let percent = 0;
  for (const promotion of stacked) {
    const params = validDiscountPercentParams(promotion.ruleParameters);
    if (params !== null && params.targetExternalIds === undefined) {
      percent += params.percent;
    }
  }
  return Math.min(percent, DISCOUNT_PERCENT_MAX);
}

/**
 * The price a position should carry after the promotion discount, kopecks.
 *
 * - `priceMinor` is the position's base price (MoySklad keeps it intact when
 *   discounts are expressed through the `discount` field);
 * - `currentMinor` is what the position costs right now — its effective
 *   price, i.e. the base price after the position's own `discount` percent
 *   (see effectivePriceMinor; the `discountedPrice` field is silently
 *   dropped by MoySklad, ADR 0027);
 * - `minPriceMinor` is the MoySklad "минимальная цена" of the product — the
 *   same floor bonus redemptions respect (ADR 0008); unknown = no clamp;
 * - `discountPercent` is the stacked whole-receipt percent;
 * - `discountFixedMinor` sums fixed-amount promotions matching this position
 *   (ADR 0023); the fixed amount is subtracted after the percent.
 *
 * Returns null when nothing has to change. Loya discounts but never raises:
 * when the cashier already went deeper than the promotion, the position
 * stays as is — that also keeps repeated webhook/poller passes stable
 * (recompute-and-diff, no patch loops). A difference within
 * PRICE_TOLERANCE_MINOR counts as already applied.
 */
export function targetPositionPriceMinor(
  priceMinor: number,
  currentMinor: number,
  minPriceMinor: number | null,
  discountPercent: number,
  discountFixedMinor = 0,
  positionPercent = 0,
): number | null {
  if (priceMinor <= 0) return null;
  const capped = Math.min(
    Math.max(discountPercent + Math.max(positionPercent, 0), 0),
    DISCOUNT_PERCENT_MAX,
  );
  let target = Math.floor((priceMinor * (100 - capped)) / 100);
  target -= Math.max(discountFixedMinor, 0);
  if (target < 0) target = 0;
  const clamped =
    minPriceMinor !== null ? Math.max(target, minPriceMinor) : target;
  return currentMinor - clamped > PRICE_TOLERANCE_MINOR ? clamped : null;
}

/**
 * Fixed kopecks off a specific position from the stacked selections (ADR 0023):
 * every fixed-kind promotion whose targets include the product (or that has
 * no target filter) contributes its amount.
 */
export function positionFixedDiscountMinor(
  promotions: DiscountPromotionSelection[],
  externalId: string | null,
): number {
  let total = 0;
  for (const promotion of promotions) {
    if (promotion.kind !== 'fixed') continue;
    if (
      externalId !== null &&
      (promotion.targetExternalIds === null ||
        promotion.targetExternalIds.includes(externalId))
    ) {
      total += promotion.amountMinor;
    }
  }
  return total;
}

/**
 * Percent off a specific position from TARGETED percent promotions (ADR 0026
 * name-mode sibling for receipts): every percent-kind promotion whose
 * targets include the product contributes its percent. Receipt-wide percent
 * promotions are NOT counted here — their percent is already summed into
 * DiscountSelection.percent.
 */
export function positionPercentDiscount(
  promotions: DiscountPromotionSelection[],
  externalId: string | null,
): number {
  if (externalId === null) return 0;
  let total = 0;
  for (const promotion of promotions) {
    if (promotion.kind !== 'percent') continue;
    if (
      promotion.targetExternalIds !== null &&
      promotion.targetExternalIds.includes(externalId)
    ) {
      total += promotion.percent;
    }
  }
  return total;
}

/** Cheap probe: does any active discount promotion exist for this receipt? */
export async function hasActiveDiscountPromotions(
  db: Db,
  tenantId: string,
  storeId: string,
  at = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(promotions)
    .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.status, 'active'),
        inArray(promotionRules.ruleType, [
          'discount_percent',
          'discount_fixed',
        ]),
        or(isNull(promotions.startsAt), lte(promotions.startsAt, at)),
        or(isNull(promotions.endsAt), gte(promotions.endsAt, at)),
        sql`(
          not exists (select 1 from promotion_stores ps where ps.promotion_id = ${promotions.id})
          or exists (
            select 1 from promotion_stores ps2
            where ps2.promotion_id = ${promotions.id} and ps2.store_id = ${storeId}
          )
        )`,
      ),
    );
  return (row?.count ?? 0) > 0;
}

/**
 * Active discount promotions for the receipt (no store rows = all stores),
 * priority asc with createdAt tie-break, stacked per combination modes —
 * mirrors applicableAccrualPromotions in ledger.service (ADR 0011). Receipt
 * conditions and per-member limits filter the result (ADR 0023).
 */
export async function selectActiveDiscount(
  db: Db,
  tenantId: string,
  storeId: string,
  at = new Date(),
  args: SelectDiscountArgs = {},
): Promise<DiscountSelection> {
  const candidateRows = await db
    .select({
      id: promotions.id,
      title: promotions.title,
      version: promotions.version,
      combinationMode: promotions.combinationMode,
      ruleType: promotionRules.ruleType,
      ruleParameters: promotionRules.parameters,
      conditions: promotions.conditions,
      limits: promotions.limits,
      timezone: promotions.timezone,
    })
    .from(promotions)
    .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.status, 'active'),
        inArray(promotionRules.ruleType, [
          'discount_percent',
          'discount_fixed',
        ]),
        or(isNull(promotions.startsAt), lte(promotions.startsAt, at)),
        or(isNull(promotions.endsAt), gte(promotions.endsAt, at)),
        sql`(
          not exists (select 1 from promotion_stores ps where ps.promotion_id = ${promotions.id})
          or exists (
            select 1 from promotion_stores ps2
            where ps2.promotion_id = ${promotions.id} and ps2.store_id = ${storeId}
          )
        )`,
      ),
    )
    .orderBy(promotions.priority, promotions.createdAt);

  // A promotion may carry several rules; keep only its first valid discount
  // row (either kind). Invalid parameters and config are audited rejections;
  // unmet receipt conditions just mean the promotion does not apply here.
  const rows: (typeof candidateRows)[number][] = [];
  const rejected: RejectedDiscountPromotion[] = [];
  const seen = new Set<string>();
  const conditionsById = new Map<
    string,
    ReturnType<typeof parseConditions>
  >();
  for (const row of candidateRows) {
    const percentParams =
      row.ruleType === 'discount_percent'
        ? validDiscountPercentParams(row.ruleParameters)
        : null;
    const fixed =
      percentParams === null && row.ruleType === 'discount_fixed'
        ? validDiscountFixed(row.ruleParameters)
        : null;
    if (percentParams === null && fixed === null) {
      rejected.push({
        id: row.id,
        title: row.title,
        version: row.version,
        ruleParameters: row.ruleParameters,
        reason: 'invalid_rule_parameters',
      });
      continue;
    }
    if (seen.has(row.id)) continue;
    const conditions = parseConditions(row.conditions);
    if (conditions === null) {
      rejected.push({
        id: row.id,
        title: row.title,
        version: row.version,
        ruleParameters: row.ruleParameters,
        reason: 'invalid_conditions',
      });
      continue;
    }
    conditionsById.set(row.id, conditions);
    seen.add(row.id);
    rows.push(row);
  }

    // Receipt-level conditions (ADR 0023). Birthday promotions need the
    // member's birthDate — one select by the PK (ADR 0026-followup).
    const [memberBirthDate] = args.memberId
      ? await db
          .select({ birthDate: members.birthDate })
          .from(members)
          .where(eq(members.id, args.memberId))
          .limit(1)
      : [];
    const applicableRows = rows.filter((row) => {
      const conditions = conditionsById.get(row.id)!;
      return matchesReceiptConditions(conditions, {
        at,
        timezone: row.timezone,
        items: args.items ?? null,
        memberBirthDate: memberBirthDate?.birthDate ?? null,
      });
    });
    if (applicableRows.length === 0) return { percent: 0, promotions: [], rejected };

  // Per-member limits (ADR 0023): applications of the same promotion count
  // against the limit inside the window; anonymous receipts cannot be
  // checked, so a limited promotion never applies to them.
  const limitedRows = [];
  if (args.memberId) {
    const limitedIds = applicableRows
      .filter((row) => parsePerMemberLimit(row.limits) !== null)
      .map((row) => row.id);
    const applicationRows = limitedIds.length
      ? await db
          .select({
            promotionId: promotionApplications.promotionId,
            appliedAt: promotionApplications.appliedAt,
          })
          .from(promotionApplications)
          .where(
            and(
              inArray(promotionApplications.promotionId, limitedIds),
              eq(promotionApplications.memberId, args.memberId),
            ),
          )
      : [];
    for (const row of applicableRows) {
      const limit = parsePerMemberLimit(row.limits);
      if (limit === null) {
        limitedRows.push(row);
        continue;
      }
      const windowStart = zonedWindowStart(at, row.timezone, limit.period);
      const used = applicationRows.filter(
        (application) =>
          application.promotionId === row.id &&
          (windowStart === null ||
            new Date(application.appliedAt).getTime() >= windowStart.getTime()),
      ).length;
      if (used < limit.count) {
        limitedRows.push(row);
      } else {
        rejected.push({
          id: row.id,
          title: row.title,
          version: row.version,
          ruleParameters: row.ruleParameters,
          reason: 'member_limit_reached',
        });
      }
    }
  } else {
    // Anonymous receipt: only unlimited promotions may apply.
    for (const row of applicableRows) {
      if (parsePerMemberLimit(row.limits) === null) {
        limitedRows.push(row);
      } else {
        rejected.push({
          id: row.id,
          title: row.title,
          version: row.version,
          ruleParameters: row.ruleParameters,
          reason: 'member_unknown',
        });
      }
    }
  }
  if (limitedRows.length === 0) return { percent: 0, promotions: [], rejected };

  const ids = limitedRows.map((row) => row.id);
  const partnerRows = await db
    .select({
      promotionId: promotionCombinations.promotionId,
      allowedPromotionId: promotionCombinations.allowedPromotionId,
    })
    .from(promotionCombinations)
    .where(inArray(promotionCombinations.promotionId, ids));

  const partners = new Map<string, Set<string>>();
  for (const row of partnerRows) {
    let set = partners.get(row.promotionId);
    if (!set) {
      set = new Set();
      partners.set(row.promotionId, set);
    }
    set.add(row.allowedPromotionId);
  }

  const stacked = selectStackablePromotions(
    limitedRows.map((row) => ({
      ...row,
      combinationMode: row.combinationMode as StackCandidate['combinationMode'],
    })),
    (id) => partners.get(id) ?? new Set<string>(),
  );

  const selections: DiscountPromotionSelection[] = stacked.map((row) => {
    const percentParams = validDiscountPercentParams(row.ruleParameters);
    if (percentParams !== null) {
      return {
        id: row.id,
        title: row.title,
        version: row.version,
        kind: 'percent' as const,
        percent: percentParams.percent,
        amountMinor: 0,
        targetExternalIds: percentParams.targetExternalIds ?? null,
      };
    }
    const fixed = validDiscountFixed(row.ruleParameters)!;
    return {
      id: row.id,
      title: row.title,
      version: row.version,
      kind: 'fixed' as const,
      percent: 0,
      amountMinor: fixed.amountMinor,
      targetExternalIds: fixed.targetExternalIds ?? null,
    };
  });

  return {
    percent: stackDiscountPercent(stacked),
    promotions: selections,
    rejected,
  };
}
