import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { eq, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { tenants } from "../database/schema.js";

/** Manual boundaries: score 3 above/at the high bound, 1 below the low one. */
export interface RfmThresholds {
  /** Recency: days — at or below low → 3, at or below high → 2. */
  recencyLow: number;
  recencyHigh: number;
  /** Frequency: at or above high → 3, at or above low → 2. */
  frequencyLow: number;
  frequencyHigh: number;
  /** Monetary, kopecks: at or above high → 3, at or above low → 2. */
  monetaryLow: number;
  monetaryHigh: number;
}

export interface RfmSettings {
  days: number;
  mode: "auto" | "manual";
  thresholds?: RfmThresholds;
}

export interface RfmSegmentDef {
  key: string;
  title: string;
  group: "best" | "good" | "bad";
}

/** R,F,M ∈ 1..3 → segment. Documented table, mirrors the Teyca ten. */
const CODE_TABLE: Record<string, string> = {
  "333": "champions",
  "332": "active",
  "331": "active",
  "323": "loyal",
  "322": "potential",
  "321": "first",
  "313": "first",
  "312": "first",
  "311": "first",
  "233": "loyal",
  "232": "loyal",
  "231": "potential",
  "223": "loyal",
  "222": "potential",
  "221": "sleeping",
  "213": "once",
  "212": "sleeping",
  "211": "sleeping",
  "133": "keep",
  "132": "keep",
  "131": "once",
  "123": "keep",
  "122": "once",
  "121": "sleeping",
  "113": "once",
  "112": "sleeping",
  "111": "lost",
};

export const RFM_SEGMENTS: RfmSegmentDef[] = [
  { key: "champions", title: "Чемпионы", group: "best" },
  { key: "active", title: "Активные", group: "best" },
  { key: "loyal", title: "Лояльные", group: "good" },
  { key: "potential", title: "Перспективные", group: "good" },
  { key: "first", title: "Первые покупки", group: "good" },
  { key: "new", title: "Новые", group: "good" },
  { key: "keep", title: "Нельзя терять", group: "bad" },
  { key: "once", title: "Разовые", group: "bad" },
  { key: "sleeping", title: "В спячке", group: "bad" },
  { key: "lost", title: "Потерянные", group: "bad" },
];

export interface RfmRow {
  memberId: string;
  phone: string;
  cardNumber: number | null;
  lastName: string | null;
  firstName: string | null;
  recencyDays: number;
  frequency: number;
  monetaryMinor: number;
  code: string;
  segment: string;
}

export interface RfmReport {
  settings: RfmSettings;
  thresholdsUsed: RfmThresholds;
  totalMembers: number;
  segments: {
    key: string;
    title: string;
    group: RfmSegmentDef["group"];
    count: number;
    percent: number;
    codes: string[];
  }[];
}

const DEFAULT_SETTINGS: RfmSettings = { days: 360, mode: "auto" };

/**
 * RFM-анализ по окну покупок (Teyca parity): recency/frequency/monetary per
 * member, auto tercile thresholds or manual boundaries, the classic
 * 3×3×3 → 10 segments table. New members without purchases fall into «Новые».
 */
@Injectable()
export class RfmService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async analyze(tenantId: string, override?: Partial<RfmSettings>): Promise<RfmReport> {
    const settings = { ...(await this.loadSettings(tenantId)), ...override };
    settings.days = clampDays(settings.days);

    const rows = await this.fetchRows(tenantId, settings.days);
    const newcomers = await this.countNewcomers(tenantId, settings.days);
    const scored =
      settings.mode === "manual" && settings.thresholds
        ? rows.map((row) => {
            const code = scoreCode(row, settings.thresholds!);
            return { ...row, code, segment: CODE_TABLE[code] ?? "once" };
          })
        : autoScore(rows);
    const thresholdsUsed =
      settings.mode === "manual" && settings.thresholds
        ? settings.thresholds
        : autoThresholds(scored);

    const counts = new Map<string, number>();
    const codesBySegment = new Map<string, Set<string>>();
    for (const row of scored) {
      counts.set(row.segment, (counts.get(row.segment) ?? 0) + 1);
      const set = codesBySegment.get(row.segment) ?? new Set<string>();
      set.add(row.code);
      codesBySegment.set(row.segment, set);
    }
    if (newcomers > 0) {
      counts.set("new", newcomers);
      codesBySegment.set("new", new Set(["—"]));
    }

    const total = rows.length + newcomers;
    return {
      settings,
      thresholdsUsed,
      totalMembers: total,
      segments: RFM_SEGMENTS.map((def) => {
        const count = counts.get(def.key) ?? 0;
        return {
          ...def,
          count,
          percent: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
          codes: [...(codesBySegment.get(def.key) ?? [])].sort(),
        };
      }),
    };
  }

  /** Paged member list of one segment (recomputes the analysis). */
  async members(
    tenantId: string,
    segment: string,
    page: number,
    limit: number,
  ): Promise<{ items: RfmRow[]; total: number; page: number; limit: number }> {
    if (segment === "new") {
      const settings = await this.loadSettings(tenantId);
      const rows = await this.fetchNewcomers(tenantId, clampDays(settings.days));
      const start = (page - 1) * limit;
      return {
        items: rows.slice(start, start + limit),
        total: rows.length,
        page,
        limit,
      };
    }
    const settings = await this.loadSettings(tenantId);
    const scored = await this.scoredRows(tenantId, settings);
    const rows = scored.filter((row) => row.segment === segment);
    const start = (page - 1) * limit;
    return { items: rows.slice(start, start + limit), total: rows.length, page, limit };
  }

  /** Raw rows with score codes and segments attached. */
  private async scoredRows(tenantId: string, settings: RfmSettings): Promise<RfmRow[]> {
    const rows = await this.fetchRows(tenantId, clampDays(settings.days));
    if (settings.mode === "manual" && settings.thresholds) {
      for (const row of rows) {
        row.code = scoreCode(row, settings.thresholds);
        row.segment = CODE_TABLE[row.code] ?? "once";
      }
      return rows;
    }
    return autoScore(rows);
  }

  async saveSettings(tenantId: string, settings: RfmSettings): Promise<RfmSettings> {
    const normalized: RfmSettings = {
      days: clampDays(settings.days),
      mode: settings.mode === "manual" ? "manual" : "auto",
      ...(settings.mode === "manual" && settings.thresholds
        ? { thresholds: normalizeThresholds(settings.thresholds) }
        : {}),
    };
    const [row] = await this.db
      .select({ settings: tenants.settings })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (!row) throw new NotFoundException("Tenant not found");
    const merged = { ...(row.settings as Record<string, unknown>), rfm: normalized };
    await this.db.update(tenants).set({ settings: merged, updatedAt: new Date() }).where(eq(tenants.id, tenantId));
    return normalized;
  }

  async loadSettings(tenantId: string): Promise<RfmSettings> {
    const [row] = await this.db
      .select({ settings: tenants.settings })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (!row) throw new NotFoundException("Tenant not found");
    const saved = (row.settings as Record<string, unknown> | null)?.rfm as
      | Partial<RfmSettings>
      | undefined;
    return { ...DEFAULT_SETTINGS, ...saved };
  }

  private async effectiveDays(tenantId: string): Promise<number> {
    return clampDays((await this.loadSettings(tenantId)).days);
  }

  private async fetchRows(tenantId: string, days: number): Promise<RfmRow[]> {
    const rows = await this.db.execute(sql`
      select m.id as member_id, m.phone, m.card_number, m.last_name, m.first_name,
             extract(day from now() - max(p.purchased_at))::int as recency_days,
             count(p.id)::int as frequency,
             coalesce(sum(p.amount_minor), 0)::bigint as monetary_minor
      from purchases p
      join members m on m.id = p.member_id
      where p.tenant_id = ${tenantId}
        and p.purchased_at >= now() - (${days} || ' days')::interval
      group by m.id, m.phone, m.card_number, m.last_name, m.first_name
      order by count(p.id) desc, sum(p.amount_minor) desc
    `);
    const list =
      (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return (list as Record<string, unknown>[]).map((r) => ({
      memberId: String(r.member_id),
      phone: typeof r.phone === "string" ? r.phone : "",
      cardNumber: r.card_number === null ? null : Number(r.card_number),
      lastName: r.last_name as string | null,
      firstName: r.first_name as string | null,
      recencyDays: Number(r.recency_days),
      frequency: Number(r.frequency),
      monetaryMinor: Number(r.monetary_minor),
      code: "",
      segment: "",
    }));
  }

  private async countNewcomers(tenantId: string, days: number): Promise<number> {
    const rows = await this.db.execute(sql`
      select count(*)::int as count
      from members m
      where m.tenant_id = ${tenantId}
        and m.created_at >= now() - (${days} || ' days')::interval
        and not exists (select 1 from purchases p where p.member_id = m.id)
    `);
    const list =
      (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return Number((list as { count: number }[])[0]?.count ?? 0);
  }

  private async fetchNewcomers(tenantId: string, days: number): Promise<RfmRow[]> {
    const rows = await this.db.execute(sql`
      select m.id as member_id, m.phone, m.card_number, m.last_name, m.first_name
      from members m
      where m.tenant_id = ${tenantId}
        and m.created_at >= now() - (${days} || ' days')::interval
        and not exists (select 1 from purchases p where p.member_id = m.id)
      order by m.created_at desc
    `);
    const list =
      (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return (list as Record<string, unknown>[]).map((r) => ({
      memberId: String(r.member_id),
      phone: typeof r.phone === "string" ? r.phone : "",
      cardNumber: r.card_number === null ? null : Number(r.card_number),
      lastName: r.last_name as string | null,
      firstName: r.first_name as string | null,
      recencyDays: 0,
      frequency: 0,
      monetaryMinor: 0,
      code: "—",
      segment: "new",
    }));
  }
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_SETTINGS.days;
  return Math.min(1095, Math.max(30, Math.round(days)));
}

function normalizeThresholds(t: RfmThresholds): RfmThresholds {
  const num = (v: number) => (Number.isFinite(v) ? Math.max(0, v) : 0);
  return {
    recencyLow: num(t.recencyLow),
    recencyHigh: Math.max(num(t.recencyLow), num(t.recencyHigh)),
    frequencyLow: Math.max(1, num(t.frequencyLow)),
    frequencyHigh: Math.max(Math.max(1, num(t.frequencyLow)), num(t.frequencyHigh)),
    monetaryLow: num(t.monetaryLow),
    monetaryHigh: Math.max(num(t.monetaryLow), num(t.monetaryHigh)),
  };
}

/**
 * Auto mode: percentile-rank scoring. Each dimension is ranked over its
 * distinct values; the top third gets 3, the middle 2, the bottom 1.
 * Robust for small bases where raw tercile boundaries degenerate.
 */
function autoScore(rows: RfmRow[]): RfmRow[] {
  const rRank = rankIndex(rows.map((r) => -r.recencyDays)); // smaller recency is better
  const fRank = rankIndex(rows.map((r) => r.frequency));
  const mRank = rankIndex(rows.map((r) => r.monetaryMinor));
  return rows.map((row, i) => {
    const code = `${band(rRank[i])}${band(fRank[i])}${band(mRank[i])}`;
    return { ...row, code, segment: CODE_TABLE[code] ?? "once" };
  });
}

/** Distinct sorted values → index of a value's position, normalized later. */
function rankIndex(values: number[]): number[] {
  const distinct = [...new Set(values)].sort((a, b) => a - b);
  if (distinct.length === 1) return values.map(() => 0.5);
  return values.map((value) => distinct.indexOf(value) / (distinct.length - 1));
}

/** Percentile 0..1 → score band 1..3. */
function band(percentile: number): number {
  if (percentile >= 2 / 3) return 3;
  if (percentile >= 1 / 3) return 2;
  return 1;
}

/** Tercile values of the actual distribution — for display in the settings. */
function autoThresholds(rows: RfmRow[]): RfmThresholds {
  if (rows.length === 0) {
    return normalizeThresholds({
      recencyLow: 30,
      recencyHigh: 90,
      frequencyLow: 2,
      frequencyHigh: 5,
      monetaryLow: 100_000,
      monetaryHigh: 500_000,
    });
  }
  const pick = (values: number[], q: number): number => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  };
  return normalizeThresholds({
    recencyLow: pick(rows.map((r) => r.recencyDays), 1 / 3),
    recencyHigh: pick(rows.map((r) => r.recencyDays), 2 / 3),
    frequencyLow: pick(rows.map((r) => r.frequency), 1 / 3),
    frequencyHigh: pick(rows.map((r) => r.frequency), 2 / 3),
    monetaryLow: pick(rows.map((r) => r.monetaryMinor), 1 / 3),
    monetaryHigh: pick(rows.map((r) => r.monetaryMinor), 2 / 3),
  });
}

function scoreCode(row: RfmRow, t: RfmThresholds): string {
  const r =
    row.recencyDays <= t.recencyLow ? 3 : row.recencyDays <= t.recencyHigh ? 2 : 1;
  const f = row.frequency >= t.frequencyHigh ? 3 : row.frequency >= t.frequencyLow ? 2 : 1;
  const m =
    row.monetaryMinor >= t.monetaryHigh ? 3 : row.monetaryMinor >= t.monetaryLow ? 2 : 1;
  return `${r}${f}${m}`;
}