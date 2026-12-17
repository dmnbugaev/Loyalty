import { describe, expect, it, vi } from 'vitest';
import {
  allocateRedemptionDiscount,
  MoyskladRedemptionService,
  type RedeemablePosition,
} from './moysklad-redemption.service.js';

type Row = Record<string, unknown>;

function selectReturning(rows: Row[]) {
  const promise = Promise.resolve(rows) as Promise<Row[]> & {
    from(): unknown;
    where(): unknown;
    limit(): unknown;
    orderBy(): unknown;
  };
  promise.from = () => promise;
  promise.where = () => promise;
  promise.limit = () => promise;
  promise.orderBy = () => promise;
  return promise;
}

/** Selects are consumed in call order: candidates → applied marker → min prices. */
function fakeSelectDb(results: Row[][]) {
  const queue = [...results];
  return {
    select() {
      return selectReturning(queue.shift() ?? []);
    },
  };
}

describe('allocateRedemptionDiscount', () => {
  const positions: RedeemablePosition[] = [
    { positionId: 'p1', assortmentId: 'a1', priceMinor: 10000, currentMinor: 10000, minPriceMinor: 8000, quantity: 1 },
    { positionId: 'p2', assortmentId: 'a2', priceMinor: 5000, currentMinor: 5000, minPriceMinor: 4000, quantity: 2 },
    // no known minimum price — not discountable (ADR 0008)
    { positionId: 'p3', assortmentId: 'a3', priceMinor: 9000, currentMinor: 9000, minPriceMinor: null, quantity: 1 },
  ];

  it('absorbs from the largest headroom first', () => {
    // p1 headroom 2000, p2 headroom 1000
    const allocation = allocateRedemptionDiscount(positions, 2500);
    expect(allocation).toEqual(
      new Map([
        ['p1', 8000],
        ['p2', 4500],
      ]),
    );
  });

  it('returns null when headroom cannot absorb the whole discount', () => {
    expect(allocateRedemptionDiscount(positions, 3001)).toBeNull();
  });

  it('ignores positions without a minimum price', () => {
    const only = [positions[2]];
    expect(allocateRedemptionDiscount(only, 1)).toBeNull();
  });
});

describe('MoyskladRedemptionService.applyForSaleDoc', () => {
  const tenant = { id: 't1', slug: 'bunker' };

  function saleDoc() {
    return {
      id: 'doc-1',
      sum: '30000',
      positions: {
        rows: [
          {
            id: 'p1',
            price: '10000',
            quantity: 1,
            assortment: {
              meta: {
                href: `https://api.moysklad.ru/api/remap/1.2/entity/product/${'11111111-1111-1111-1111-111111111111'}`,
              },
            },
          },
          {
            id: 'p2',
            price: '20000',
            quantity: 1,
            assortment: {
              meta: {
                href: `https://api.moysklad.ru/api/remap/1.2/entity/product/${'22222222-2222-2222-2222-222222222222'}`,
              },
            },
          },
        ],
      },
    };
  }

  function candidate(id: string) {
    return {
      id,
      pointsRequested: 150,
      minPriceCapPoints: 200,
      updatedAt: new Date(),
    };
  }

  function makeService(db: unknown, moysklad: unknown, audit: unknown) {
    return new MoyskladRedemptionService(
      db as never,
      moysklad as never,
      audit as never,
    );
  }

  it('does not patch when headroom cannot cover the discount', async () => {
    const db = fakeSelectDb([
      [candidate('r1')], // one pending redemption
      [], // no applied marker
      [{ externalId: '11111111-1111-1111-1111-111111111111', minPriceMinor: '9000' }],
      [{ externalId: '22222222-2222-2222-2222-222222222222', minPriceMinor: '12000' }],
    ]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      { accountId: 'acc-1', memberId: 'm1' },
    );

    // 150 ₽ = 15000 kopecks, headroom p1 = 1000 + p2 = 8000 → 9000 < 15000.
    expect(result.redemptionRequestId).toBeNull();
    expect(moysklad.patchSalePosition).not.toHaveBeenCalled();
  });

  it('applies the discount when headroom is sufficient', async () => {
    const db = fakeSelectDb([
      [candidate('r1')],
      [],
      [
        { externalId: '11111111-1111-1111-1111-111111111111', minPriceMinor: '8500' },
        { externalId: '22222222-2222-2222-2222-222222222222', minPriceMinor: '5000' },
      ],
    ]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      { accountId: 'acc-1', memberId: 'm1' },
    );

    expect(result.redemptionRequestId).toBe('r1');
    // 150 ₽ = 15000 kopecks; p2 headroom 15000 absorbs everything → only p2
    // is patched, down to its minimum price 5000 (base price 20000 → the
    // MoySklad discount percent that yields 5000, ADR 0027).
    expect(moysklad.patchSalePosition).toHaveBeenCalledTimes(1);
    const calls = moysklad.patchSalePosition.mock.calls as unknown as Array<
      [string, string, string, string, { discount: number }]
    >;
    expect(calls[0][3]).toBe('p2');
    expect(calls[0][4].discount).toBe(75);
    expect(audit.recordAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'redemption.discount_applied' }),
    );
  });

  it('does not patch a receipt older than the retroactive window', async () => {
    // 2026-12-17 incident: the webhook/poller delivers documents with a lag;
    // patching an already-charged receipt understates the MoySklad revenue.
    const db = fakeSelectDb([[candidate('r1')]]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      {
        accountId: 'acc-1',
        memberId: 'm1',
        saleAt: new Date(Date.now() - 31 * 60 * 1000),
      },
    );

    expect(result.redemptionRequestId).toBeNull();
    expect(result.note).toContain('too old');
    expect(moysklad.patchSalePosition).not.toHaveBeenCalled();
    expect(audit.recordAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'redemption.discount_skipped',
        details: expect.objectContaining({ reason: 'retroactive_window' }),
      }),
    );
  });

  it('still patches a receipt delivered within the retroactive window', async () => {
    const db = fakeSelectDb([
      [candidate('r1')],
      [],
      [
        { externalId: '11111111-1111-1111-1111-111111111111', minPriceMinor: '8500' },
        { externalId: '22222222-2222-2222-2222-222222222222', minPriceMinor: '5000' },
      ],
    ]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      {
        accountId: 'acc-1',
        memberId: 'm1',
        saleAt: new Date(Date.now() - 60 * 1000),
      },
    );

    expect(result.redemptionRequestId).toBe('r1');
    expect(moysklad.patchSalePosition).toHaveBeenCalledTimes(1);
  });

  it('skips below_min_price without patching and records an audit event', async () => {
    const db = fakeSelectDb([
      [candidate('r1')],
      [],
      [
        { externalId: '11111111-1111-1111-1111-111111111111', minPriceMinor: '9500' },
        { externalId: '22222222-2222-2222-2222-222222222222', minPriceMinor: '19000' },
      ],
    ]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      { accountId: 'acc-1', memberId: 'm1' },
    );

    expect(result.redemptionRequestId).toBeNull();
    expect(moysklad.patchSalePosition).not.toHaveBeenCalled();
    expect(audit.recordAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'redemption.discount_skipped',
        details: expect.objectContaining({ reason: 'below_min_price' }),
      }),
    );
  });

  it('treats an already-applied document as a replay without patching', async () => {
    const db = fakeSelectDb([
      [candidate('r1')],
      [{ id: 'audit-1' }], // applied marker exists
    ]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      { accountId: 'acc-1', memberId: 'm1' },
    );

    expect(result.redemptionRequestId).toBe('r1');
    expect(result.note).toContain('already applied');
    expect(moysklad.patchSalePosition).not.toHaveBeenCalled();
  });

  it('does not patch when several redemptions are pending', async () => {
    const db = fakeSelectDb([[candidate('r1'), candidate('r2')]]);
    const moysklad = {
      saleDocumentById: vi.fn(async () => saleDoc()),
      patchSalePosition: vi.fn(async () => undefined),
    };
    const audit = { recordAsync: vi.fn(async () => undefined) };
    const service = makeService(db, moysklad, audit);

    const result = await service.applyForSaleDoc(
      tenant,
      'retaildemand',
      'doc-1',
      'store-1',
      { accountId: 'acc-1', memberId: 'm1' },
    );

    expect(result.redemptionRequestId).toBeNull();
    expect(result.note).toContain('ambiguous');
    expect(moysklad.patchSalePosition).not.toHaveBeenCalled();
  });
});
