import { afterEach, describe, expect, it } from 'vitest';
import {
  manualDiscountPoints,
  manualRedemptionEnabled,
  type ManualDiscountLine,
} from './loyalty-api.service.js';

describe('manualDiscountPoints', () => {
  const line = (baseMinor: number, promoUnitMinor = baseMinor, qty = 1): ManualDiscountLine => ({
    baseMinor,
    promoUnitMinor,
    qty,
  });

  it('burns the unexplained money part of a manual discount receipt', () => {
    // 2990 −30% = 2093 ₽ paid; base 299000, promo explains nothing.
    expect(manualDiscountPoints([line(299000)], 209300, 0, 1000)).toBe(897);
  });

  it('ignores promotion-explained price — only the rest is a redemption', () => {
    // Base 590 ₽, «Товар недели» explains 82,40 ₽ (unit 507,60), buyer paid it.
    expect(manualDiscountPoints([line(59000, 50760)], 50760, 0, 1000)).toBe(0);
  });

  it('adds a manual discount on top of an explained promotion', () => {
    // Base 590 ₽, promo price 507,60 ₽, cashier additionally discounted to
    // 500,00 ₽ → 7,60 ₽ = 7 points.
    expect(manualDiscountPoints([line(59000, 50760)], 50000, 0, 1000)).toBe(7);
  });

  it('treats a sub-ruble residue as rounding, not a redemption', () => {
    expect(manualDiscountPoints([line(9900)], 9900 - 99, 0, 1000)).toBe(0);
  });

  it('caps the burn at the account balance', () => {
    // 897 ₽ unexplained but the member holds only 318 points.
    expect(manualDiscountPoints([line(299000)], 209300, 0, 318)).toBe(318);
  });

  it('never burns anything for a zero balance', () => {
    expect(manualDiscountPoints([line(299000)], 209300, 0, 0)).toBe(0);
  });

  it('excludes the POS redemption already paid in points', () => {
    // 4615 ₽ gross, buyer spent 897 points → paid 3718 ₽; unexplained = 0.
    expect(manualDiscountPoints([line(461500)], 371800, 89700, 1000)).toBe(0);
  });

  it('handles multi-position receipts', () => {
    // 789 ₽ gross across three lines, cashier −248 ₽ manual.
    expect(
      manualDiscountPoints(
        [line(35000), line(9900), line(10000), line(24000)],
        54100,
        0,
        1000,
      ),
    ).toBe(248);
  });
});

describe('manualRedemptionEnabled', () => {
  afterEach(() => {
    delete process.env.LOYALTY_API_MANUAL_REDEMPTION;
  });

  it('is on by default', () => {
    delete process.env.LOYALTY_API_MANUAL_REDEMPTION;
    expect(manualRedemptionEnabled()).toBe(true);
  });

  it('can be switched off for incident audits', () => {
    for (const value of ['false', '0', 'off', 'OFF ']) {
      process.env.LOYALTY_API_MANUAL_REDEMPTION = value;
      expect(manualRedemptionEnabled()).toBe(false);
    }
    process.env.LOYALTY_API_MANUAL_REDEMPTION = 'true';
    expect(manualRedemptionEnabled()).toBe(true);
  });
});
