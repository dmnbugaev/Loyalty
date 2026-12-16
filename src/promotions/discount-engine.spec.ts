import { describe, expect, it } from 'vitest';
import {
  discountPercentForTarget,
  effectivePriceMinor,
  positionPercentDiscount,
  stackDiscountPercent,
  targetPositionPriceMinor,
} from './discount-engine.js';

describe('stackDiscountPercent', () => {
  it('sums percents of stacked promotions', () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 10 } },
        { ruleParameters: { percent: 6 } },
      ]),
    ).toBe(16);
  });

  it('caps the sum at 100%', () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 70 } },
        { ruleParameters: { percent: 60 } },
      ]),
    ).toBe(100);
  });

  it('ignores missing or invalid parameters', () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: {} },
        { ruleParameters: { percent: -5 } },
        { ruleParameters: null },
      ]),
    ).toBe(0);
  });
});

describe('targetPositionPriceMinor', () => {
  it('discounts the base price', () => {
    // 100 000 kopecks (1000₽) at 10% → 90 000.
    expect(targetPositionPriceMinor(100_000, 100_000, null, 10)).toBe(90_000);
  });

  it('floors the kopecks', () => {
    // 999 × 90% = 899.1 → floor 899.
    expect(targetPositionPriceMinor(999, 999, null, 10)).toBe(899);
  });

  it('never raises a deeper manual discount', () => {
    // Cashier already discounted to 80 000; promotion 10% wants 90 000.
    expect(targetPositionPriceMinor(100_000, 80_000, null, 10)).toBeNull();
  });

  it('treats a kopeck-level difference as already applied (ADR 0027)', () => {
    // MoySklad keeps 6 digits of the discount percent; its rounding may sit
    // a kopeck off our floor math — patching that would loop forever.
    expect(targetPositionPriceMinor(100_000, 90_001, null, 10)).toBeNull();
    expect(targetPositionPriceMinor(100_000, 90_002, null, 10)).toBe(90_000);
  });

  it('recomputes when the current price is higher than the target', () => {
    expect(targetPositionPriceMinor(100_000, 100_000, null, 10)).toBe(90_000);
  });

  it('clamps to the product minimum price (ADR 0008 floor)', () => {
    // 10% of 100 000 = 90 000, but the minimum price is 95 000.
    expect(targetPositionPriceMinor(100_000, 100_000, 95_000, 10)).toBe(95_000);
  });

  it('deepens a manual discount up to the minimum price floor', () => {
    // Cashier discounted to 97 000 (3%); promotion 10% wants 90 000 but the
    // floor is 95 000 — the deepest legal price wins over the manual one.
    expect(targetPositionPriceMinor(100_000, 97_000, 95_000, 10)).toBe(95_000);
  });

  it('skips zero and negative prices', () => {
    expect(targetPositionPriceMinor(0, 0, null, 10)).toBeNull();
    expect(targetPositionPriceMinor(-100, -100, null, 10)).toBeNull();
  });
});

describe('effectivePriceMinor', () => {
  it('applies the discount percent to the base price', () => {
    expect(effectivePriceMinor(100_000, 10)).toBe(90_000);
    expect(effectivePriceMinor(35_000, 14.285714)).toBe(30_000);
    expect(effectivePriceMinor(9_900, 50.505051)).toBe(4_900);
  });

  it('treats a missing discount as the base price', () => {
    expect(effectivePriceMinor(35_000, 0)).toBe(35_000);
  });

  it('clamps absurd percents', () => {
    expect(effectivePriceMinor(35_000, -5)).toBe(35_000);
    expect(effectivePriceMinor(35_000, 150)).toBe(0);
  });
});

describe('discountPercentForTarget', () => {
  it('yields a percent that reproduces the target price exactly', () => {
    expect(discountPercentForTarget(35_000, 30_000)).toBe(14.285714);
    expect(discountPercentForTarget(9_900, 4_900)).toBe(50.505051);
  });

  it('combines percent and fixed into one position percent (ADR 0023 + 0027)', () => {
    // 10% + 50₽ off 350₽ → floor(350₽×0.9) − 50₽ = 265₽.
    const target = targetPositionPriceMinor(35_000, 35_000, null, 10, 5_000);
    expect(target).toBe(26_500);
    expect(effectivePriceMinor(35_000, discountPercentForTarget(35_000, target!)!)).toBe(
      26_500,
    );
  });

  it('caps the target at the base price and at zero', () => {
    expect(discountPercentForTarget(35_000, 40_000)).toBe(0);
    expect(discountPercentForTarget(35_000, 0)).toBe(100);
  });

  it('returns null for a zero/negative base price', () => {
    expect(discountPercentForTarget(0, 100)).toBeNull();
    expect(discountPercentForTarget(-5, 100)).toBeNull();
  });
});

describe('stackDiscountPercent — targeted percents', () => {
  it('counts only receipt-wide percents, skips targeted ones', () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 10 } },
        { ruleParameters: { percent: 50, targetExternalIds: ['a'] } },
      ]),
    ).toBe(10);
  });

  it('still caps receipt-wide percents at 100%', () => {
    expect(
      stackDiscountPercent([
        { ruleParameters: { percent: 70 } },
        { ruleParameters: { percent: 60 } },
      ]),
    ).toBe(100);
  });
});

describe('positionPercentDiscount', () => {
  const selections = [
    { id: 'p1', title: 't', version: 1, kind: 'percent' as const, percent: 50, amountMinor: 0, targetExternalIds: ['cart'] },
    { id: 'p2', title: 't', version: 1, kind: 'percent' as const, percent: 10, amountMinor: 0, targetExternalIds: null },
    { id: 'f1', title: 't', version: 1, kind: 'fixed' as const, percent: 0, amountMinor: 500, targetExternalIds: ['cart'] },
  ];

  it('sums targeted percent promotions matching the product', () => {
    expect(positionPercentDiscount(selections, 'cart')).toBe(50);
  });

  it('returns 0 for products outside the targets and for null ids', () => {
    expect(positionPercentDiscount(selections, 'other')).toBe(0);
    expect(positionPercentDiscount(selections, null)).toBe(0);
  });
});

describe('targetPositionPriceMinor — position percent', () => {
  it('applies the position percent on top of the receipt-wide one', () => {
    // 10 000 kopecks, 10% receipt-wide + 50% position = 40% of the price.
    expect(targetPositionPriceMinor(10_000, 10_000, null, 10, 0, 50)).toBe(4_000);
  });

  it('caps the combined percent at 100 and floors kopecks', () => {
    // 30% receipt-wide + 50% position = 80% combined → 2000.2 floored to 2000.
    expect(targetPositionPriceMinor(10_001, 10_001, null, 30, 0, 50)).toBe(2_000);
    // 80 + 50 caps at 100% → the position costs nothing.
    expect(targetPositionPriceMinor(10_001, 10_001, null, 80, 0, 50)).toBe(0);
  });

  it('still clamps to the minimum price', () => {
    expect(targetPositionPriceMinor(10_000, 10_000, 6_000, 10, 0, 50)).toBe(6_000);
  });
});
