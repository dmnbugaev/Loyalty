import {
  cashbackStepProgress,
  checkRedemptionLimits,
  computeAccrualPoints,
  computeCashbackPercent,
  minPriceCapPoints,
  tierFromSpend,
  type TieredCashbackParams,
} from './rules-engine.js';

/** Loya defaults: 3% base, +1% per 3000 ₽, Свой from 10 000 ₽, Босс from 20 000 ₽. */
const loyaParams: TieredCashbackParams = {
  ruleType: 'tiered_cashback',
  basePercent: 3,
  stepMinor: 300_000,
  stepPercent: 1,
  tiers: [
    { key: 'friend', name: 'Друг', thresholdMinor: 0 },
    { key: 'insider', name: 'Свой', thresholdMinor: 1_000_000 },
    { key: 'boss', name: 'Босс', thresholdMinor: 2_000_000 },
  ],
};

describe('rules engine (pure math)', () => {
  it('5% of 1000 rubles is exactly 50 points (floor)', () => {
    expect(
      computeAccrualPoints(100_000n, {
        ruleType: 'accrual_percent',
        percent: 5,
      }),
    ).toBe(50);
  });

  it('floor rounding drops fractional points', () => {
    // 5% of 999.99 ₽ = 49.9995 → 49
    expect(
      computeAccrualPoints(99_999n, {
        ruleType: 'accrual_percent',
        percent: 5,
      }),
    ).toBe(49);
  });

  it('round and ceil modes behave', () => {
    // 5% of 1010 ₽ = 50.5 → round 51 (banker-free), ceil 51, floor 50
    expect(
      computeAccrualPoints(101_000n, {
        ruleType: 'accrual_percent',
        percent: 5,
        rounding: 'round',
      }),
    ).toBe(51);
    expect(
      computeAccrualPoints(101_000n, {
        ruleType: 'accrual_percent',
        percent: 5,
        rounding: 'ceil',
      }),
    ).toBe(51);
    expect(
      computeAccrualPoints(101_000n, {
        ruleType: 'accrual_percent',
        percent: 5,
      }),
    ).toBe(50);
  });

  it('per-purchase cap clamps the result', () => {
    expect(
      computeAccrualPoints(1_000_000n, {
        ruleType: 'accrual_percent',
        percent: 5,
        maxPointsPerPurchase: 100,
      }),
    ).toBe(100);
  });

  it('tiny purchases floor to zero', () => {
    expect(
      computeAccrualPoints(1_000n, { ruleType: 'accrual_percent', percent: 5 }),
    ).toBe(0);
  });

  it('redemption share cap: 50% of 1000 ₽ allows at most 500 points', () => {
    expect(
      checkRedemptionLimits({
        pointsRequested: 500,
        purchaseAmountMinor: 100_000n,
        balance: 1000,
        params: { ruleType: 'redemption_cap', maxPercentOfPurchase: 50 },
      }),
    ).toBeNull();
    expect(
      checkRedemptionLimits({
        pointsRequested: 501,
        purchaseAmountMinor: 100_000n,
        balance: 1000,
        params: { ruleType: 'redemption_cap', maxPercentOfPurchase: 50 },
      }),
    ).toBe('over_purchase_share');
  });

  it('balance check runs even without caps', () => {
    expect(
      checkRedemptionLimits({
        pointsRequested: 10,
        purchaseAmountMinor: 100_000n,
        balance: 9,
      }),
    ).toBe('over_balance');
  });

  it('minimum-price cap: only the headroom above minPrice may be spent', () => {
    // Juice: 550 ₽ with a 500 ₽ minimum → 50 points of headroom, ×2 units.
    const cap = minPriceCapPoints(
      [
        { productId: 'a', qty: 2, unitPriceMinor: 55_000 },
        { productId: 'b', qty: 1, unitPriceMinor: 30_000 },
      ],
      new Map([
        ['a', 50_000],
        ['b', null], // no minimum set — cannot be discounted
      ]),
    );
    expect(cap).toBe(100); // 2 × (550 − 500) ₽ in points

    expect(
      checkRedemptionLimits({
        pointsRequested: 100,
        purchaseAmountMinor: 140_000n,
        balance: 100_000,
        minPriceCap: cap,
      }),
    ).toBeNull();
    expect(
      checkRedemptionLimits({
        pointsRequested: 101,
        purchaseAmountMinor: 140_000n,
        balance: 100_000,
        minPriceCap: cap,
      }),
    ).toBe('below_min_price');
  });

  it('minimum-price cap is ignored when the product is unknown', () => {
    const cap = minPriceCapPoints(
      [{ productId: 'x', qty: 1, unitPriceMinor: 55_000 }],
      new Map(),
    );
    expect(cap).toBe(0);
  });
});

describe('tiered cashback (Loya)', () => {
  it('zero spend pays the base 3%', () => {
    expect(computeCashbackPercent(0, loyaParams)).toBe(3);
  });

  it('a purchase that completes a step is paid at the higher percent', () => {
    // 2999.99 ₽ → still 3%; exactly 3000 ₽ → 4%
    expect(computeCashbackPercent(299_999n, loyaParams)).toBe(3);
    expect(computeCashbackPercent(300_000n, loyaParams)).toBe(4);
  });

  it('percent climbs 1% per full 3000 ₽', () => {
    expect(computeCashbackPercent(600_000n, loyaParams)).toBe(5);
    expect(computeCashbackPercent(900_000n, loyaParams)).toBe(6);
    expect(computeCashbackPercent(1_200_000n, loyaParams)).toBe(7);
    expect(computeCashbackPercent(2_000_000n, loyaParams)).toBe(9);
  });

  it('maxPercent caps the growth', () => {
    expect(
      computeCashbackPercent(600_000n, { ...loyaParams, maxPercent: 5 }),
    ).toBe(5);
    expect(
      computeCashbackPercent(3_000_000n, { ...loyaParams, maxPercent: 5 }),
    ).toBe(5);
  });

  it('tiers: 11 000 ₽ is Свой, 20 000 ₽ is Босс, nothing spent is Друг', () => {
    expect(tierFromSpend(0, loyaParams.tiers)?.key).toBe('friend');
    expect(tierFromSpend(999_999n, loyaParams.tiers)?.key).toBe('friend');
    expect(tierFromSpend(1_100_000n, loyaParams.tiers)?.key).toBe('insider');
    expect(tierFromSpend(2_000_000n, loyaParams.tiers)?.key).toBe('boss');
  });

  it('step progress: halfway through the current 3000 ₽', () => {
    expect(cashbackStepProgress(0, loyaParams)).toBe(0);
    expect(cashbackStepProgress(150_000n, loyaParams)).toBe(0.5);
    expect(cashbackStepProgress(300_000n, loyaParams)).toBe(0);
  });

  it('step progress is null once the percent cap is reached', () => {
    expect(
      cashbackStepProgress(600_000n, { ...loyaParams, maxPercent: 5 }),
    ).toBeNull();
    expect(
      cashbackStepProgress(599_999n, { ...loyaParams, maxPercent: 5 }),
    ).not.toBeNull();
  });

  it('rejects invalid persisted accrual percents instead of clamping or throwing RangeError', () => {
    for (const percent of [
      -1,
      101,
      10.5,
      NaN,
      undefined,
      'abc',
      null,
    ] as unknown as number[]) {
      expect(() =>
        computeAccrualPoints(100_000n, {
          ruleType: 'accrual_percent',
          percent,
        }),
      ).toThrow('Invalid accrual percent');
    }
  });
});
