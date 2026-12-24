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
