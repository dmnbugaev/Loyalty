import { describe, expect, it } from 'vitest';
import {
  matchesReceiptConditions,
  parseConditions,
  parsePerMemberLimit,
  productsConditionMet,
  zonedDayOfWeek,
  zonedWindowStart,
} from './promotion-conditions.js';

// 2026-12-09 is a Wednesday; 16:00 Moscow = 13:00 UTC.
const WEDNESDAY = new Date('2026-12-09T13:00:00.000Z');
const THURSDAY = new Date('2026-12-10T13:00:00.000Z');
const TZ = 'Europe/Moscow';

describe('parseConditions', () => {
  it('accepts empty conditions', () => {
    expect(parseConditions(null)).toEqual({
      products: null,
      daysOfWeek: null,
      birthday: false,
    });
    expect(parseConditions({})).toEqual({
      products: null,
      daysOfWeek: null,
      birthday: false,
    });
  });

  it('parses product and weekday conditions', () => {
    const parsed = parseConditions({
      products: { externalIds: ['a', 'b'], minQtyPerItem: 2 },
      daysOfWeek: [3, 7],
    });
    expect(parsed?.products?.externalIds.has('a')).toBe(true);
    expect(parsed?.products?.minQtyPerItem).toBe(2);
    expect(parsed?.daysOfWeek?.has(3)).toBe(true);
  });

  it('rejects invalid shapes', () => {
    expect(parseConditions({ unknown: 1 })).toBeNull();
    expect(parseConditions({ products: {} })).toBeNull();
    expect(parseConditions({ products: { externalIds: [], minQtyPerItem: 1 } })).toBeNull();
    expect(parseConditions({ products: { externalIds: ['a'], minQtyPerItem: 0 } })).toBeNull();
    expect(parseConditions({ daysOfWeek: [0] })).toBeNull();
    expect(parseConditions({ daysOfWeek: [8] })).toBeNull();
    expect(parseConditions({ daysOfWeek: 'wed' })).toBeNull();
  });
});

describe('productsConditionMet', () => {
  const parsed = parseConditions({
    products: { externalIds: ['cart-1'], minQtyPerItem: 2 },
  })!;

  it('requires the threshold on a single position (one + one different SKUs is not enough)', () => {
    expect(productsConditionMet(parsed, [
      { externalId: 'cart-1', quantity: 1 },
      { externalId: 'cart-2', quantity: 1 },
    ])).toBe(false);
    expect(productsConditionMet(parsed, [
      { externalId: 'cart-1', quantity: 2 },
    ])).toBe(true);
    expect(productsConditionMet(parsed, [
      { externalId: 'cart-3', quantity: 5 },
      { externalId: 'cart-1', quantity: 3 },
    ])).toBe(true);
  });

  it('fails closed when items are unknown', () => {
    expect(productsConditionMet(parsed, undefined)).toBe(false);
    expect(productsConditionMet(parsed, null)).toBe(false);
  });

  it('passes when the promotion has no product condition', () => {
    const empty = parseConditions(null)!;
    expect(productsConditionMet(empty, undefined)).toBe(true);
  });
});

describe('matchesReceiptConditions', () => {
  it('honours the promotion timezone for weekdays', () => {
    expect(zonedDayOfWeek(WEDNESDAY, TZ)).toBe(3);
    expect(zonedDayOfWeek(WEDNESDAY, 'UTC')).toBe(3);
    // Late-evening UTC edge: 20:59Z is still Wednesday 23:59 in Moscow,
    // 21:00Z is already Thursday 00:00.
    expect(zonedDayOfWeek(new Date('2026-12-09T20:59:59.000Z'), TZ)).toBe(3);
    expect(zonedDayOfWeek(new Date('2026-12-09T21:00:00.000Z'), TZ)).toBe(4);

    const wednesday = parseConditions({ daysOfWeek: [3] })!;
    expect(matchesReceiptConditions(wednesday, { at: WEDNESDAY, timezone: TZ })).toBe(true);
    expect(matchesReceiptConditions(wednesday, { at: THURSDAY, timezone: TZ })).toBe(false);
  });

  it('combines products and weekdays with И', () => {
    const both = parseConditions({
      products: { externalIds: ['x'], minQtyPerItem: 2 },
      daysOfWeek: [3],
    })!;
    expect(
      matchesReceiptConditions(both, {
        at: WEDNESDAY,
        timezone: TZ,
        items: [{ externalId: 'x', quantity: 2 }],
      }),
    ).toBe(true);
    expect(
      matchesReceiptConditions(both, {
        at: THURSDAY,
        timezone: TZ,
        items: [{ externalId: 'x', quantity: 2 }],
      }),
    ).toBe(false);
    expect(
      matchesReceiptConditions(both, {
        at: WEDNESDAY,
        timezone: TZ,
        items: [{ externalId: 'x', quantity: 1 }],
      }),
    ).toBe(false);
  });

  it('returns null weekday for an unknown timezone (fail closed)', () => {
    const wednesday = parseConditions({ daysOfWeek: [3] })!;
    expect(
      matchesReceiptConditions(wednesday, { at: WEDNESDAY, timezone: 'Mars/Olympus' }),
    ).toBe(false);
  });
});

describe('zonedWindowStart', () => {
  it('per_day starts at local midnight', () => {
    // Local midnight of Wed 2026-12-09 in Moscow = 2026-12-08T21:00Z.
    expect(zonedWindowStart(WEDNESDAY, TZ, 'per_day')?.toISOString()).toBe(
      '2026-12-08T21:00:00.000Z',
    );
  });

  it('per_week starts on Monday', () => {
    // Wednesday 2026-12-09 belongs to the week starting Monday 2026-12-07 (00:00 Moscow).
    expect(zonedWindowStart(WEDNESDAY, TZ, 'per_week')?.toISOString()).toBe(
      '2026-12-06T21:00:00.000Z',
    );
  });

  it('per_month starts on the 1st', () => {
    expect(zonedWindowStart(WEDNESDAY, TZ, 'per_month')?.toISOString()).toBe(
      '2026-11-30T21:00:00.000Z',
    );
  });

  it('all_time has no window', () => {
    expect(zonedWindowStart(WEDNESDAY, TZ, 'all_time')).toBeNull();
  });
});

describe('parsePerMemberLimit', () => {
  it('parses count with an explicit or implicit period', () => {
    expect(parsePerMemberLimit({ perMember: { count: 1 } })).toEqual({
      count: 1,
      period: 'all_time',
    });
    expect(
      parsePerMemberLimit({ perMember: { count: 3, period: 'per_month' } }),
    ).toEqual({ count: 3, period: 'per_month' });
  });

  it('returns null for no limit or invalid shapes', () => {
    expect(parsePerMemberLimit(null)).toBeNull();
    expect(parsePerMemberLimit({})).toBeNull();
    expect(parsePerMemberLimit({ perMember: { count: 0 } })).toBeNull();
    expect(parsePerMemberLimit({ perMember: { count: 1, period: 'forever' } })).toBeNull();
    expect(parsePerMemberLimit({ perMember: { period: 'per_day' } })).toBeNull();
  });
});

describe('minQtyTotal condition (суммарно по списку)', () => {
  const items = [
    { externalId: 'xros-mango', quantity: 1 },
    { externalId: 'xros-ice', quantity: 1 },
    { externalId: 'other', quantity: 5 },
  ];

  it('parses minQtyTotal and rejects mixing it with minQtyPerItem', () => {
    const parsed = parseConditions({
      products: { externalIds: ['xros-mango', 'xros-ice'], minQtyTotal: 2 },
    });
    expect(parsed?.products?.minQtyTotal).toBe(2);
    expect(parsed?.products?.minQtyPerItem).toBeUndefined();
    expect(
      parseConditions({
        products: {
          externalIds: ['a'],
          minQtyPerItem: 1,
          minQtyTotal: 2,
        },
      }),
    ).toBeNull();
    expect(parseConditions({ products: { externalIds: ['a'] } })).toBeNull();
  });

  it('fires when listed SKUs together reach the threshold', () => {
    const parsed = parseConditions({
      products: { externalIds: ['xros-mango', 'xros-ice'], minQtyTotal: 2 },
    })!;
    expect(productsConditionMet(parsed, items)).toBe(true);
  });

  it('does not fire below the total threshold and ignores other products', () => {
    const parsed = parseConditions({
      products: { externalIds: ['xros-mango', 'xros-ice'], minQtyTotal: 3 },
    })!;
    expect(productsConditionMet(parsed, items)).toBe(false);
    const alone = parseConditions({
      products: { externalIds: ['other'], minQtyTotal: 6 },
    })!;
    expect(productsConditionMet(alone, items)).toBe(false);
  });

  it('keeps the per-item mode working', () => {
    const parsed = parseConditions({
      products: { externalIds: ['xros-mango'], minQtyPerItem: 2 },
    })!;
    expect(productsConditionMet(parsed, items)).toBe(false);
  });
});

describe('birthday condition (в день рождения участника)', () => {
  const at = new Date('2026-12-17T10:00:00Z');
  const tz = 'Europe/Saratov'; // UTC+3 → локально 17.12 13:00

  it('parses birthday:true and rejects other values', () => {
    const parsed = parseConditions({ birthday: true });
    expect(parsed?.birthday).toBe(true);
    expect(parseConditions({ birthday: false })).toBeNull();
    expect(parseConditions({ birthday: 'yes' })).toBeNull();
  });

  it('fires when the birth day+month matches the sale date', () => {
    const parsed = parseConditions({ birthday: true })!;
    // 17.12 — тот же день/месяц.
    expect(
      matchesReceiptConditions(parsed, {
        at,
        timezone: tz,
        memberBirthDate: '1995-12-17',
      }),
    ).toBe(true);
  });

  it('does not fire on other dates, other years of the same date or unknown birthdays', () => {
    const parsed = parseConditions({ birthday: true })!;
    const args = (birth: string | null) => ({
      at,
      timezone: tz,
      memberBirthDate: birth,
    });
    expect(matchesReceiptConditions(parsed, args('1995-12-16'))).toBe(false);
    expect(matchesReceiptConditions(parsed, args('1995-01-17'))).toBe(false);
    expect(matchesReceiptConditions(parsed, args(null))).toBe(false);
  });

  it('combines with daysOfWeek (both must hold)', () => {
    const parsed = parseConditions({ birthday: true, daysOfWeek: [4] })!; // четверг 17.12.2026
    expect(
      matchesReceiptConditions(parsed, {
        at,
        timezone: tz,
        memberBirthDate: '1990-12-17',
      }),
    ).toBe(true);
    const mondayOnly = parseConditions({ birthday: true, daysOfWeek: [1] })!;
    expect(
      matchesReceiptConditions(mondayOnly, {
        at,
        timezone: tz,
        memberBirthDate: '1990-12-17',
      }),
    ).toBe(false);
  });
});
