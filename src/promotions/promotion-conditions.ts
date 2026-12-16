/**
 * Receipt-level promotion conditions and per-member limits (ADR 0023).
 *
 * Pure functions here; the DB side (validation on save) lives in
 * PromotionsService and the selection queries live in the engines. Both the
 * accrual and the discount engine consume the same parse + match helpers so
 * a promotion triggers identically no matter which effect it carries.
 *
 * Conditions JSON shape (stored in promotions.conditions):
 *   products:   { externalIds: string[], minQtyPerItem?: int >= 1, minQtyTotal?: int >= 1 }
 *               exactly one of minQtyPerItem / minQtyTotal:
 *               minQtyPerItem — every listed SKU alone must reach the qty;
 *               minQtyTotal  — the listed SKUs together must reach the qty.
 *   daysOfWeek: number[] (ISO 1..7, Monday = 1)
 *   birthday:   true — the member's birthDate (day+month) must match the
 *               sale date in the network timezone; members without a known
 *               birthday never match.
 *
 * Limits JSON shape (stored in promotions.limits):
 *   perMember: { count: int >= 1, period: all_time | per_day | per_week | per_month }
 */

/** A receipt line item reduced to what the conditions engine needs. */
export interface ReceiptItem {
  externalId: string;
  quantity: number;
}

export interface ParsedConditions {
  products: {
    externalIds: Set<string>;
    minQtyPerItem?: number;
    minQtyTotal?: number;
  } | null;
  daysOfWeek: Set<number> | null;
  birthday: boolean;
}

export const PER_MEMBER_PERIODS = [
  'all_time',
  'per_day',
  'per_week',
  'per_month',
] as const;
export type PerMemberPeriod = (typeof PER_MEMBER_PERIODS)[number];

export interface ParsedPerMemberLimit {
  count: number;
  period: PerMemberPeriod;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Monday: 1,
  Tuesday: 2,
  Wednesday: 3,
  Thursday: 4,
  Friday: 5,
  Saturday: 6,
  Sunday: 7,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/**
 * Parses the stored conditions JSON. Returns null when the shape is invalid —
 * engines must reject such a promotion instead of applying it blindly.
 */
export function parseConditions(raw: unknown): ParsedConditions | null {
  if (raw === null || raw === undefined) {
    return { products: null, daysOfWeek: null, birthday: false };
  }
  if (!isRecord(raw)) return null;
  let products: ParsedConditions['products'] = null;
  let daysOfWeek: ParsedConditions['daysOfWeek'] = null;
  let birthday = false;
  for (const key of Object.keys(raw)) {
    if (key !== 'products' && key !== 'daysOfWeek' && key !== 'birthday')
      return null;
  }
  if (raw.products !== undefined) {
    if (!isRecord(raw.products)) return null;
    for (const key of Object.keys(raw.products)) {
      if (key !== 'externalIds' && key !== 'minQtyPerItem' && key !== 'minQtyTotal')
        return null;
    }
    const externalIds = raw.products.externalIds;
    const minQtyPerItem = raw.products.minQtyPerItem;
    const minQtyTotal = raw.products.minQtyTotal;
    if (
      !Array.isArray(externalIds) ||
      externalIds.length === 0 ||
      !externalIds.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return null;
    }
    const validQty = (value: unknown): boolean =>
      typeof value === 'number' && Number.isInteger(value) && value >= 1;
    // Exactly one threshold: mixing them would make the semantics ambiguous.
    if (minQtyPerItem !== undefined && minQtyTotal !== undefined) return null;
    if (
      minQtyPerItem === undefined &&
      minQtyTotal === undefined
    ) {
      return null;
    }
    if (minQtyPerItem !== undefined && !validQty(minQtyPerItem)) return null;
    if (minQtyTotal !== undefined && !validQty(minQtyTotal)) return null;
    products = {
      externalIds: new Set(externalIds as string[]),
      ...(minQtyPerItem !== undefined
        ? { minQtyPerItem: minQtyPerItem as number }
        : {}),
      ...(minQtyTotal !== undefined ? { minQtyTotal: minQtyTotal as number } : {}),
    };
  }
  if (raw.daysOfWeek !== undefined) {
    const days = raw.daysOfWeek;
    if (
      !Array.isArray(days) ||
      days.length === 0 ||
      !days.every(
        (day) =>
          typeof day === 'number' &&
          Number.isInteger(day) &&
          day >= 1 &&
          day <= 7,
      )
    ) {
      return null;
    }
    daysOfWeek = new Set(days as number[]);
  }
  if (raw.birthday !== undefined) {
    if (raw.birthday !== true) return null;
    birthday = true;
  }
  return { products, daysOfWeek, birthday };
}

/**
 * True when the receipt satisfies the product condition. minQtyPerItem: at
 * least one listed SKU alone carries the qty (ИЛИ across items). minQtyTotal:
 * the listed SKUs together carry the qty. No position data — fail-safe no.
 */
export function productsConditionMet(
  parsed: ParsedConditions,
  items: ReceiptItem[] | null | undefined,
): boolean {
  if (!parsed.products) return true;
  if (!items) return false;
  const products = parsed.products;
  if (products.minQtyTotal !== undefined) {
    let total = 0;
    for (const item of items) {
      if (products.externalIds.has(item.externalId)) total += item.quantity;
    }
    return total >= products.minQtyTotal;
  }
  return items.some(
    (item) =>
      products.externalIds.has(item.externalId) &&
      item.quantity >= (products.minQtyPerItem ?? 1),
  );
}

/**
 * Local wall-clock parts of `at` rendered in `timeZone`, keyed by part name.
 */
function zonedParts(
  at: Date,
  timeZone: string,
): Record<string, string> | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'long',
      hour12: false,
    });
    return Object.fromEntries(
      formatter.formatToParts(at).map((part) => [part.type, part.value]),
    );
  } catch {
    return null;
  }
}

/**
 * Start of `at`'s local calendar day/week/month in `timeZone`, as a UTC
 * instant (the standard offset trick: render the wall clock as if it were
 * UTC, diff against the real instant, shift by that offset).
 */
export function zonedWindowStart(
  at: Date,
  timeZone: string,
  period: PerMemberPeriod,
): Date | null {
  const parts = zonedParts(at, timeZone);
  if (!parts) return null;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const asUtc = Date.UTC(
    year,
    month - 1,
    day,
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second),
  );
  const offset = asUtc - at.getTime();
  switch (period) {
    case 'all_time':
      return null;
    case 'per_day':
      return new Date(Date.UTC(year, month - 1, day) - offset);
    case 'per_week': {
      // ISO week starts Monday.
      const weekday = WEEKDAY_INDEX[parts.weekday] ?? 1;
      return new Date(
        Date.UTC(year, month - 1, day - (weekday - 1)) - offset,
      );
    }
    case 'per_month':
      return new Date(Date.UTC(year, month - 1, 1) - offset);
  }
}

/** ISO weekday (1..7, Monday = 1) of `at` in `timeZone`; null on a bad zone. */
export function zonedDayOfWeek(at: Date, timeZone: string): number | null {
  const parts = zonedParts(at, timeZone);
  if (!parts) return null;
  return WEEKDAY_INDEX[parts.weekday] ?? null;
}

export function matchesReceiptConditions(
  parsed: ParsedConditions,
  args: {
    at: Date;
    timezone: string;
    items?: ReceiptItem[] | null;
    memberBirthDate?: string | null;
  },
): boolean {
  if (parsed.daysOfWeek) {
    const weekday = zonedDayOfWeek(args.at, args.timezone);
    if (weekday === null || !parsed.daysOfWeek.has(weekday)) return false;
  }
  if (
    parsed.birthday &&
    !isBirthday(args.memberBirthDate ?? null, args.at, args.timezone)
  )
    return false;
  return productsConditionMet(parsed, args.items);
}

/**
 * День рождения участника: день и месяц даты рождения (stored as
 * 'YYYY-MM-DD') совпадают с днём и месяцем продажи в таймзоне сети.
 * Участники без известной даты рождения не подходят.
 */
function isBirthday(
  memberBirthDate: string | null,
  at: Date,
  timezone: string,
): boolean {
  // 'YYYY-MM-DD' → месяц и день как строки 'MM' и 'DD'.
  const birthMonth = memberBirthDate?.slice(5, 7);
  const birthDay = memberBirthDate?.slice(8, 10);
  if (!birthMonth || !birthDay) return false;
  const parts = zonedParts(at, timezone);
  if (!parts) return false;
  return parts.month === birthMonth && parts.day === birthDay;
}

/** Parses promotions.limits.perMember; null = no limit or an invalid shape. */
export function parsePerMemberLimit(raw: unknown): ParsedPerMemberLimit | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return null;
  const perMember = raw.perMember;
  if (perMember === undefined) return null;
  if (!isRecord(perMember)) return null;
  const count = perMember.count;
  const period = perMember.period === undefined ? 'all_time' : perMember.period;
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    typeof period !== 'string' ||
    !(PER_MEMBER_PERIODS as readonly string[]).includes(period)
  ) {
    return null;
  }
  return { count, period: period as PerMemberPeriod };
}
