/**
 * Price-discount promotions (ADR 0016). While accrual_percent promotions
 * change how many points a sale earns, discount_percent promotions change
 * what the customer pays: the MoySklad sale document gets its positions
 * discounted automatically when a member is punched in.
 *
 * Pure math here; the DB selection lives in selectActiveDiscount.
 */

import { and, eq, inArray, isNull, lte, gte, or, sql } from 'drizzle-orm';
import { type Db } from '../database/database.module.js';
import {
  promotionCombinations,
  promotions,
  promotionRules,
} from '../database/schema.js';
import {
  selectStackablePromotions,
  type StackCandidate,
} from './promotion-combination.js';

/** Parameters of a promotion_rules row with ruleType "discount_percent". */
export interface DiscountPercentParams {
  /** Receipt discount percent, integer 1..100. */
  percent: number;
}

export interface DiscountPromotionSelection {
  id: string;
  title: string;
  version: number;
  percent: number;
}

export interface RejectedDiscountPromotion {
  id: string;
  title: string;
  version: number;
  ruleParameters: unknown;
}

export interface DiscountSelection {
  percent: number;
  promotions: DiscountPromotionSelection[];
  rejected: RejectedDiscountPromotion[];
}

export const DISCOUNT_PERCENT_MAX = 100;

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
 * Stacked discount percent of the active promotions for the store: each
 * stacked promotion contributes its percent, the sum may never exceed 100%
 * (same greedy selection as accrual promotions, ADR 0011/0016).
 */
export function stackDiscountPercent(
  stacked: { ruleParameters: unknown }[],
): number {
  let percent = 0;
  for (const promotion of stacked) {
    const value = validDiscountPercent(promotion.ruleParameters);
    if (value !== null) percent += value;
  }
  return Math.min(percent, DISCOUNT_PERCENT_MAX);
}

/**
 * The price a position should carry after the promotion discount, kopecks.
 *
 * - `priceMinor` is the position's base price (MoySklad keeps it intact when
 *   discounts are expressed through the `discount` field);
 * - `currentMinor` is what the position costs right now (discountedPrice or
 *   price when no discount is set yet);
 * - `minPriceMinor` is the MoySklad "минимальная цена" of the product — the
 *   same floor bonus redemptions respect (ADR 0008); unknown = no clamp.
 *
 * Returns null when nothing has to change. Loya discounts but never raises:
 * when the cashier already went deeper than the promotion, the position
 * stays as is — that also keeps repeated webhook/poller passes stable
 * (recompute-and-diff, no patch loops).
 */
export function targetPositionPriceMinor(
  priceMinor: number,
  currentMinor: number,
  minPriceMinor: number | null,
  discountPercent: number,
): number | null {
  if (priceMinor <= 0) return null;
  const capped = Math.min(Math.max(discountPercent, 0), DISCOUNT_PERCENT_MAX);
  const target = Math.floor((priceMinor * (100 - capped)) / 100);
  const clamped =
    minPriceMinor !== null ? Math.max(target, minPriceMinor) : target;
  const final = Math.min(currentMinor, clamped);
  return final < currentMinor ? final : null;
}

/**
 * Active discount_percent promotions for the store (no store rows = all
 * stores), priority asc with createdAt tie-break, stacked per combination
 * modes — mirrors applicableAccrualPromotions in ledger.service (ADR 0011).
 */
export async function selectActiveDiscount(
  db: Db,
  tenantId: string,
  storeId: string,
  at = new Date(),
): Promise<DiscountSelection> {
  const candidateRows = await db
    .select({
      id: promotions.id,
      title: promotions.title,
      version: promotions.version,
      combinationMode: promotions.combinationMode,
      ruleParameters: promotionRules.parameters,
    })
    .from(promotions)
    .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.status, 'active'),
        eq(promotionRules.ruleType, 'discount_percent'),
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

  // A promotion may carry several rules; keep only its first discount row.
  const rows: (typeof candidateRows)[number][] = [];
  const rejected: RejectedDiscountPromotion[] = [];
  const seen = new Set<string>();
  for (const row of candidateRows) {
    if (validDiscountPercent(row.ruleParameters) === null) {
      rejected.push({
        id: row.id,
        title: row.title,
        version: row.version,
        ruleParameters: row.ruleParameters,
      });
      continue;
    }
    if (!seen.has(row.id)) {
      seen.add(row.id);
      rows.push(row);
    }
  }
  if (rows.length === 0) return { percent: 0, promotions: [], rejected };

  const ids = rows.map((row) => row.id);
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
    rows.map((row) => ({
      ...row,
      combinationMode: row.combinationMode as StackCandidate['combinationMode'],
    })),
    (id) => partners.get(id) ?? new Set<string>(),
  );

  return {
    percent: stackDiscountPercent(stacked),
    promotions: stacked.map((row) => ({
      id: row.id,
      title: row.title,
      version: row.version,
      percent: validDiscountPercent(row.ruleParameters)!,
    })),
    rejected,
  };
}
