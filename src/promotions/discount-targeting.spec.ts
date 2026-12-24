import { describe, expect, it } from 'vitest';
import { discountTargetingError } from './discount-targeting.js';

const productTrigger = {
  products: { externalIds: ['sku-1', 'sku-2'], minQtyPerItem: 2 },
};

describe('discountTargetingError', () => {
  it('blocks a discount rule without targets under a products trigger', () => {
    const error = discountTargetingError(
      [{ ruleType: 'discount_fixed', parameters: { amountMinor: 5000 } }],
      productTrigger,
    );
    expect(error).toContain('targetExternalIds');
    expect(error).toContain('receiptWide');
  });

  it('blocks receipt-wide percent under a products trigger too', () => {
    const error = discountTargetingError(
      [{ ruleType: 'discount_percent', parameters: { percent: 50 } }],
      productTrigger,
    );
    expect(error).toContain('discount_percent');
  });

  it('allows explicit targets', () => {
    const error = discountTargetingError(
      [
        {
          ruleType: 'discount_fixed',
          parameters: { amountMinor: 5000, targetExternalIds: ['sku-1'] },
        },
      ],
      productTrigger,
    );
    expect(error).toBeNull();
  });

  it('allows receiptWide: true as the explicit acknowledgment', () => {
    const error = discountTargetingError(
      [
        {
          ruleType: 'discount_percent',
          parameters: { percent: 20, receiptWide: true },
        },
      ],
      productTrigger,
    );
    expect(error).toBeNull();
  });

  it('allows receipt-wide rules when there is no products trigger (День рождения)', () => {
    const error = discountTargetingError(
      [{ ruleType: 'discount_percent', parameters: { percent: 10 } }],
      { birthday: true },
    );
    expect(error).toBeNull();
  });

  it('ignores accrual rules', () => {
    const error = discountTargetingError(
      [{ ruleType: 'accrual_fixed', parameters: { points: 200 } }],
      productTrigger,
    );
    expect(error).toBeNull();
  });
});
