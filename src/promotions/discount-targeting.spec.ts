import { describe, expect, it } from 'vitest';
import {
  discountTargetingError,
  discountTargetOverlapConflicts,
} from './discount-targeting.js';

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

describe('discountTargetOverlapConflicts', () => {
  const self = {
    id: 'self',
    title: 'Self',
    startsAt: new Date('2026-12-19T00:00:00Z'),
    endsAt: null,
    targets: ['sprite'],
    storeIds: [],
  };

  it('flags another promotion targeting the same product in the same store', () => {
    const conflicts = discountTargetOverlapConflicts(self, [
      { ...self, id: 'other', targets: ['sprite', 'other-sku'] },
    ]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].id).toBe('other');
  });

  it('does not flag disjoint product targets', () => {
    expect(
      discountTargetOverlapConflicts(self, [
        { ...self, id: 'other', targets: ['other-sku'] },
      ]),
    ).toHaveLength(0);
  });

  it('does not flag disjoint stores', () => {
    expect(
      discountTargetOverlapConflicts(
        { ...self, storeIds: ['store-1'] },
        [{ ...self, id: 'other', targets: ['sprite'], storeIds: ['store-2'] }],
      ),
    ).toHaveLength(0);
  });

  it('flags when only one side is storeless (all stores)', () => {
    expect(
      discountTargetOverlapConflicts(
        { ...self, storeIds: ['store-1'] },
        [{ ...self, id: 'other', targets: ['sprite'], storeIds: [] }],
      ),
    ).toHaveLength(1);
  });

  it('does not flag disjoint time windows', () => {
    expect(
      discountTargetOverlapConflicts(
        { ...self, endsAt: new Date('2026-12-31T00:00:00Z') },
        [
          {
            ...self,
            id: 'other',
            targets: ['sprite'],
            startsAt: new Date('2027-01-01T00:00:00Z'),
            endsAt: new Date('2027-01-31T00:00:00Z'),
          },
        ],
      ),
    ).toHaveLength(0);
  });

  it('ignores receipt-wide rules (out of scope)', () => {
    expect(
      discountTargetOverlapConflicts(self, [
        { ...self, id: 'other', targets: null },
      ]),
    ).toHaveLength(0);
    expect(
      discountTargetOverlapConflicts({ ...self, targets: null }, [
        { ...self, id: 'other', targets: ['sprite'] },
      ]),
    ).toHaveLength(0);
  });
});
