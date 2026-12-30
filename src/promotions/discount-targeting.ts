/**
 * Incident 2026-12-24 guard (ADR 0023 amendment): a discount rule without
 * targetExternalIds discounts EVERY receipt position, so pairing it with a
 * products trigger silently discounts unrelated goods — the cartridge promo
 * (−50 ₽ from 2 pcs) discounted aromas and cheap sundries in 19 receipts.
 *
 * Such a rule must either carry explicit targetExternalIds (discount only
 * those products) or an explicit `receiptWide: true` acknowledgment in the
 * rule parameters confirming the cashier-visible receipt-wide semantics.
 */
export interface DiscountRuleLike {
  ruleType: string;
  parameters?: Record<string, unknown> | null;
}

export function discountTargetingError(
  rules: DiscountRuleLike[],
  conditions: Record<string, unknown> | null | undefined,
): string | null {
  const products = conditions?.products as Record<string, unknown> | undefined;
  const hasProductTrigger =
    products !== undefined &&
    Array.isArray(products.externalIds) &&
    products.externalIds.length > 0;
  if (!hasProductTrigger) return null;
  for (const rule of rules) {
    if (rule.ruleType !== 'discount_percent' && rule.ruleType !== 'discount_fixed')
      continue;
    const params = rule.parameters ?? {};
    if (params.targetExternalIds !== undefined) continue;
    if (params.receiptWide === true) continue;
    return (
      `${rule.ruleType}: правило скидки без targetExternalIds при товарном условии ` +
      'уменьшает КАЖДУЮ позицию чека, а не только триггерные товары (инцидент ' +
      '2026-12-24: −50 ₽ по картриджам легло на ароматы). Укажите targetExternalIds ' +
      '(скидка только на перечисленные товары) или явно подтвердите чек-скидку: ' +
      'parameters.receiptWide = true'
    );
  }
  return null;
}

/**
 * Stacked-target guard (incident 2026-12-30): targeted percents of different
 * promotions add per position (discount-engine.ts positionPercentDiscount),
 * so two active rules that cover the same product in the same store discount
 * it at the SUM — Sprite was punched at −80% (50% + 30%) and one item at
 * Энтузиастов 26 reached −100%. Receipt-wide percents are out of scope here:
 * they already discount the whole receipt and cannot be scoped per product.
 */
export interface TargetedDiscountLike {
  id: string;
  title: string;
  startsAt: Date | null;
  endsAt: Date | null;
  /** External ids the rule targets; null = receipt-wide (excluded). */
  targets: string[] | null;
  /** Store ids; empty list = all stores. */
  storeIds: string[];
}

/** Other promotions whose targets overlap `self` by product, store and time. */
export function discountTargetOverlapConflicts(
  self: TargetedDiscountLike,
  others: TargetedDiscountLike[],
): TargetedDiscountLike[] {
  if (self.targets === null || self.targets.length === 0) return [];
  return others.filter((other) => {
    if (other.id === self.id) return false;
    if (other.targets === null || other.targets.length === 0) return false;
    if (!other.targets.some((target) => self.targets!.includes(target))) {
      return false;
    }
    const timeOverlap =
      (other.startsAt === null ||
        self.endsAt === null ||
        other.startsAt <= self.endsAt) &&
      (other.endsAt === null ||
        self.startsAt === null ||
        other.endsAt >= self.startsAt);
    if (!timeOverlap) return false;
    return (
      other.storeIds.length === 0 ||
      self.storeIds.length === 0 ||
      other.storeIds.some((storeId) => self.storeIds.includes(storeId))
    );
  });
}
