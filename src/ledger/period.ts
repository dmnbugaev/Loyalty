/**
 * Calendar-month helpers for the tier engine (ADR 0006/0007). Months are
 * labeled 'YYYY-MM' in the network timezone (Europe/Moscow by default);
 * all conversions below stay in integer/exact-date land.
 */

export const NETWORK_TIMEZONE = "Europe/Moscow";

const monthFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: NETWORK_TIMEZONE,
  year: "numeric",
  month: "2-digit",
});

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: NETWORK_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Calendar month of the moment, 'YYYY-MM' (en-CA formats as YYYY-MM). */
export function periodOf(date: Date): string {
  return monthFormatter.format(date);
}

/** Previous calendar month label: periodOf('2026-01-…') === '2025-12'. */
export function previousPeriod(period: string): string {
  const [year, month] = parsePeriod(period);
  const total = year * 12 + (month - 1) - 1;
  return formatPeriod(Math.floor(total / 12), (total % 12) + 1);
}

/**
 * Exact UTC instant when the given period ends: local midnight of the 1st
 * of the following month in the network timezone. Point lots expire at
 * periodEndExclusive(earnedPeriod, 2) — points live until the end of the
 * second month after they were earned (ADR 0007).
 */
export function periodEndExclusive(period: string, plusMonths = 0): Date {
  const [year, month] = parsePeriod(period);
  const total = year * 12 + (month - 1) + plusMonths + 1;
  return zonedMonthStart(Math.floor(total / 12), (total % 12) + 1);
}

function parsePeriod(period: string): [number, number] {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) throw new Error(`Invalid period: ${period}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`Invalid period: ${period}`);
  return [year, month];
}

function formatPeriod(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

/** UTC instant of local midnight on the 1st of (year, month) in the zone. */
function zonedMonthStart(year: number, month: number): Date {
  // Converge from a UTC guess: first fix the calendar date, then snap the
  // local clock to 00:00 (Moscow is UTC+3, so a couple of iterations do).
  let utc = Date.UTC(year, month - 1, 1);
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = dayFormatter.formatToParts(new Date(utc));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const [y, m, d, hour, minute] = [
      get("year"),
      get("month"),
      get("day"),
      get("hour"),
      get("minute"),
    ];
    if (y === year && m === month && d === 1) {
      const clockOffsetMs = (hour * 60 + minute) * 60_000;
      if (clockOffsetMs === 0) return new Date(utc);
      utc -= clockOffsetMs;
      continue;
    }
    const monthDrift = (year - y) * 12 + (month - m);
    utc += monthDrift * 28 * 86_400_000 + (1 - d) * 86_400_000;
  }
  return new Date(utc);
}
