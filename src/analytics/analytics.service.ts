import { Inject, Injectable } from "@nestjs/common";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { accounts, ledgerEntries, members, promotions } from "../database/schema.js";
import { PromotionsService } from "../promotions/promotions.service.js";

export interface AnalyticsRange {
  from: Date;
  to: Date;
}

export type SalesGroupBy = "day" | "week" | "month";

export interface StatsReport {
  membersTotal: number;
  /** Members with an approved messenger identity — the installed «cards». */
  boundIdentities: number;
  activeMembers: number;
  blockedMembers: number;
  /** Registration channels (Teyca's device coverage). */
  bySource: { source: string; count: number }[];
  /** Per-network breakdown for the super admin (Teyca's per-layout issuance). */
  byTenant: { tenantId: string; tenantName: string; total: number; active: number; blocked: number }[];
}

export interface SalesReport {
  range: { from: string; to: string };
  groupBy: SalesGroupBy;
  storeId: string | null;
  /** Purchases minus refunds, kopecks. */
  revenueNetMinor: number;
  /** Sum of refunds, kopecks. */
  refundedMinor: number;
  avgCheckMinor: number | null;
  /** Distinct buyers over the period. */
  clientsCount: number;
  accrualPoints: number;
  redemptionPoints: number;
  salesCount: number;
  returnsCount: number;
  series: {
    bucket: string;
    revenueMinor: number;
    salesCount: number;
    changePercent: number | null;
  }[];
}

/**
 * All metrics are computed from real ledger/member data — no placeholders.
 * Revenue comes from purchases recorded through the program (РМК sales and
 * МойСklad-webhook accruals) — the same coverage Teyca's «Продажи» had.
 */
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly promotionsService: PromotionsService,
  ) {}

  async overview(
    tenantId: string | null,
    range: AnalyticsRange,
    includeRecentEntries = true,
  ) {
    const tenant = tenantId ? eq(ledgerEntries.tenantId, tenantId) : undefined;
    const period = and(
      gte(ledgerEntries.createdAt, range.from),
      lte(ledgerEntries.createdAt, range.to),
    );
    const memberTenant = tenantId ? eq(members.tenantId, tenantId) : undefined;
    const accountTenant = tenantId ? eq(accounts.tenantId, tenantId) : undefined;
    const promoTenant = tenantId ? eq(promotions.tenantId, tenantId) : undefined;

    const [entryRows, membersTotal, membersNew, outstanding, activePromotions, slots] =
      await Promise.all([
        this.db
          .select({
            entryType: ledgerEntries.entryType,
            count: sql<number>`count(*)::int`,
            points: sql<number>`coalesce(sum(${ledgerEntries.points}), 0)::int`,
          })
          .from(ledgerEntries)
          .where(tenant ? and(tenant, period) : period)
          .groupBy(ledgerEntries.entryType),
        this.db
          .select({ count: sql<number>`count(*)::int` })
          .from(members)
          .where(memberTenant),
        this.db
          .select({ count: sql<number>`count(*)::int` })
          .from(members)
          .where(
            memberTenant
              ? and(
                  memberTenant,
                  gte(members.createdAt, range.from),
                  lte(members.createdAt, range.to),
                )
              : and(gte(members.createdAt, range.from), lte(members.createdAt, range.to)),
          ),
        this.db
          .select({ sum: sql<number>`coalesce(sum(${accounts.balancePoints}), 0)::int` })
          .from(accounts)
          .where(accountTenant),
        this.db
          .select({ count: sql<number>`count(*)::int` })
          .from(promotions)
          .where(
            promoTenant
              ? and(promoTenant, eq(promotions.status, "active"))
              : eq(promotions.status, "active"),
          ),
        this.promotionsService.slotsReport(tenantId),
      ]);

    const recentEntries = includeRecentEntries
      ? await this.recentEntries(tenantId)
      : [];
    const dailySeries = await this.dailySeries(tenantId, range);

    const byType = new Map(entryRows.map((r) => [r.entryType, r]));
    return {
      range: { from: range.from.toISOString(), to: range.to.toISOString() },
      membersTotal: membersTotal[0]?.count ?? 0,
      membersNew: membersNew[0]?.count ?? 0,
      accrualCount: byType.get("accrual")?.count ?? 0,
      accrualPoints: byType.get("accrual")?.points ?? 0,
      redemptionCount: byType.get("redemption")?.count ?? 0,
      redemptionPoints: Math.abs(byType.get("redemption")?.points ?? 0),
      outstandingBalance: outstanding[0]?.sum ?? 0,
      activePromotions: activePromotions[0]?.count ?? 0,
      slots,
      dailySeries,
      recentEntries,
    };
  }

  /**
   * Teyca «Продажи» dashboard: revenue from purchases recorded through the
   * program (gross minus refunds), avg check, buyers, points flow, sales vs
   * returns, plus a bucketed series with day/week/month grouping.
   */
  async sales(
    tenantId: string | null,
    range: AnalyticsRange,
    storeId: string | null,
    groupBy: SalesGroupBy,
  ): Promise<SalesReport> {
    const pTenant = tenantId ? sql`and p.tenant_id = ${tenantId}` : sql``;
    const pStore = storeId ? sql`and p.store_id = ${storeId}` : sql``;
    const rpStore = storeId ? sql`and rp.store_id = ${storeId}` : sql``;
    const rTenant = tenantId ? sql`and pr.tenant_id = ${tenantId}` : sql``;
    const leTenant = tenantId ? sql`and le.tenant_id = ${tenantId}` : sql``;
    const leStore = storeId ? sql`and le.store_id = ${storeId}` : sql``;

    const kpi = await this.db.execute(sql`
      select
        (select coalesce(sum(p.amount_minor), 0) from purchases p
          where p.purchased_at >= ${range.from.toISOString()} and p.purchased_at <= ${range.to.toISOString()}
          ${pTenant} ${pStore})::bigint as gross_minor,
        (select count(*) from purchases p
          where p.purchased_at >= ${range.from.toISOString()} and p.purchased_at <= ${range.to.toISOString()}
          ${pTenant} ${pStore})::int as sales_count,
        (select count(distinct p.member_id) from purchases p
          where p.purchased_at >= ${range.from.toISOString()} and p.purchased_at <= ${range.to.toISOString()}
          ${pTenant} ${pStore})::int as clients_count,
        (select coalesce(sum(pr.amount_minor), 0) from purchase_refunds pr
          join purchases rp on rp.id = pr.purchase_id
          where pr.created_at >= ${range.from.toISOString()} and pr.created_at <= ${range.to.toISOString()}
          ${rTenant} ${rpStore})::bigint as refunded_minor,
        (select count(*) from purchase_refunds pr
          join purchases rp on rp.id = pr.purchase_id
          where pr.created_at >= ${range.from.toISOString()} and pr.created_at <= ${range.to.toISOString()}
          ${rTenant} ${rpStore})::int as returns_count,
        (select coalesce(sum(case when le.entry_type = 'accrual' then le.points end), 0) from ledger_entries le
          where le.created_at >= ${range.from.toISOString()} and le.created_at <= ${range.to.toISOString()}
          ${leTenant} ${leStore})::int as accrual_points,
        (select coalesce(sum(case when le.entry_type = 'redemption' then -le.points end), 0) from ledger_entries le
          where le.created_at >= ${range.from.toISOString()} and le.created_at <= ${range.to.toISOString()}
          ${leTenant} ${leStore})::int as redemption_points
    `);

    const trunc = groupBy === "day" ? "day" : groupBy === "week" ? "week" : "month";
    const step = groupBy === "day" ? "1 day" : groupBy === "week" ? "1 week" : "1 month";
    const series = await this.db.execute(sql`
      with buckets as (
        select generate_series(
          date_trunc(${trunc}, ${range.from.toISOString()}::timestamptz),
          date_trunc(${trunc}, ${range.to.toISOString()}::timestamptz),
          ${step}::interval
        ) as bucket
      ),
      revenue as (
        select date_trunc(${trunc}, p.purchased_at) as bucket,
               coalesce(sum(p.amount_minor), 0)::bigint as revenue_minor,
               count(*)::int as sales_count
        from purchases p
        where p.purchased_at >= ${range.from.toISOString()} and p.purchased_at <= ${range.to.toISOString()}
        ${pTenant} ${pStore}
        group by 1
      )
      select b.bucket::text as bucket,
             coalesce(r.revenue_minor, 0)::bigint as revenue_minor,
             coalesce(r.sales_count, 0)::int as sales_count
      from buckets b
      left join revenue r on r.bucket = b.bucket
      order by b.bucket
    `);

    const kpiRow = this.unwrap<{ gross_minor: string; sales_count: number; clients_count: number; refunded_minor: string; returns_count: number; accrual_points: number; redemption_points: number }>(kpi)[0];
    const seriesRows = this.unwrap<{ bucket: string; revenue_minor: string; sales_count: number }>(series);

    const grossMinor = Number(kpiRow?.gross_minor ?? 0);
    const refundedMinor = Number(kpiRow?.refunded_minor ?? 0);
    const salesCount = kpiRow?.sales_count ?? 0;
    const revenueNetMinor = grossMinor - refundedMinor;

    const points = seriesRows.map((row, index) => {
      const revenueMinor = Number(row.revenue_minor);
      const previous = index > 0 ? Number(seriesRows[index - 1].revenue_minor) : null;
      const changePercent =
        previous !== null && previous > 0
          ? Math.round(((revenueMinor - previous) / previous) * 1000) / 10
          : null;
      return {
        bucket: row.bucket.slice(0, 10),
        revenueMinor,
        salesCount: row.sales_count,
        changePercent,
      };
    });

    return {
      range: { from: range.from.toISOString(), to: range.to.toISOString() },
      groupBy,
      storeId,
      revenueNetMinor,
      refundedMinor,
      avgCheckMinor: salesCount > 0 ? Math.round(revenueNetMinor / salesCount) : null,
      clientsCount: kpiRow?.clients_count ?? 0,
      accrualPoints: kpiRow?.accrual_points ?? 0,
      redemptionPoints: kpiRow?.redemption_points ?? 0,
      salesCount,
      returnsCount: kpiRow?.returns_count ?? 0,
      series: points,
    };
  }

  /**
   * Teyca «Статистика»: member base totals, bound identities (the analogue
   * of installed cards), registration sources (device coverage) and a
   * per-network breakdown for the super admin.
   */
  async stats(tenantId: string | null): Promise<StatsReport> {
    const mTenant = tenantId ? sql`where m.tenant_id = ${tenantId}` : sql``;

    const rows = await this.db.execute(sql`
      select
        (select count(*) from members m ${mTenant})::int as members_total,
        (select count(*) from members m
          where exists (select 1 from member_identities mi where mi.member_id = m.id)
          ${tenantId ? sql`and m.tenant_id = ${tenantId}` : sql``})::int as bound_identities,
        (select count(*) from members m where m.status = 'active' ${tenantId ? sql`and m.tenant_id = ${tenantId}` : sql``})::int as active_members,
        (select count(*) from members m where m.status = 'blocked' ${tenantId ? sql`and m.tenant_id = ${tenantId}` : sql``})::int as blocked_members
    `);
    const totals = this.unwrap<{
      members_total: number;
      bound_identities: number;
      active_members: number;
      blocked_members: number;
    }>(rows)[0];

    const sourceRows = await this.db.execute(sql`
      select m.source, count(*)::int as count
      from members m
      ${mTenant}
      group by m.source
      order by count(*) desc
    `);

    const byTenant =
      tenantId === null
        ? this.unwrap<{ tenant_id: string; tenant_name: string; total: number; active: number; blocked: number }>(
            await this.db.execute(sql`
              select t.id as tenant_id, t.name as tenant_name,
                     count(m.id)::int as total,
                     count(m.id) filter (where m.status = 'active')::int as active,
                     count(m.id) filter (where m.status = 'blocked')::int as blocked
              from tenants t
              left join members m on m.tenant_id = t.id
              group by t.id, t.name
              order by count(m.id) desc
            `),
          ).map((r) => ({
            tenantId: r.tenant_id,
            tenantName: r.tenant_name,
            total: r.total,
            active: r.active,
            blocked: r.blocked,
          }))
        : [];

    return {
      membersTotal: totals?.members_total ?? 0,
      boundIdentities: totals?.bound_identities ?? 0,
      activeMembers: totals?.active_members ?? 0,
      blockedMembers: totals?.blocked_members ?? 0,
      bySource: this.unwrap<{ source: string; count: number }>(sourceRows).map((r) => ({
        source: r.source,
        count: r.count,
      })),
      byTenant,
    };
  }

  /** postgres.js wraps execute() results in { rows } — normalize both shapes. */
  private unwrap<T>(rows: unknown): T[] {
    const list = (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return list as T[];
  }

  /** Per-day accrual/redemption points and new members over the range — powers admin sparklines. */
  private async dailySeries(tenantId: string | null, range: AnalyticsRange) {
    const entryTenant = tenantId ? sql`and le.tenant_id = ${tenantId}` : sql``;
    const memberTenant = tenantId ? sql`and m.tenant_id = ${tenantId}` : sql``;
    const rows = await this.db.execute(sql`
      with days as (
        select generate_series(${range.from.toISOString()}::date, ${range.to.toISOString()}::date, '1 day')::date as day
      ),
      entries as (
        select le.created_at::date as day,
               coalesce(sum(case when le.entry_type = 'accrual' then le.points end), 0)::int as accrual_points,
               coalesce(sum(case when le.entry_type = 'redemption' then -le.points end), 0)::int as redemption_points
        from ledger_entries le
        where le.created_at >= ${range.from.toISOString()} and le.created_at <= ${range.to.toISOString()}
        ${entryTenant}
        group by 1
      ),
      new_members as (
        select m.created_at::date as day, count(*)::int as members
        from members m
        where m.created_at >= ${range.from.toISOString()} and m.created_at <= ${range.to.toISOString()}
        ${memberTenant}
        group by 1
      )
      select d.day::text as day,
             coalesce(e.accrual_points, 0)::int as accrual_points,
             coalesce(e.redemption_points, 0)::int as redemption_points,
             coalesce(n.members, 0)::int as new_members
      from days d
      left join entries e on e.day = d.day
      left join new_members n on n.day = d.day
      order by d.day
    `);
    const list = (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return (list as { day: string; accrual_points: number; redemption_points: number; new_members: number }[]).map(
      (r) => ({
        day: r.day,
        accrualPoints: r.accrual_points,
        redemptionPoints: r.redemption_points,
        newMembers: r.new_members,
      }),
    );
  }

  private async recentEntries(tenantId: string | null) {
    // Join through accounts to reach the member's phone.
    const rows = await this.db.execute(sql`
      select le.id, le.entry_type, le.points, le.created_at, m.phone
      from ledger_entries le
      join accounts a on a.id = le.account_id
      join members m on m.id = a.member_id
      ${tenantId ? sql`where le.tenant_id = ${tenantId}` : sql``}
      order by le.created_at desc
      limit 10
    `);
    const list = (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return (list as {
      id: string;
      entry_type: string;
      points: number;
      created_at: string;
      phone: string;
    }[]).map((r) => ({
      id: r.id,
      entryType: r.entry_type,
      points: r.points,
      createdAt: r.created_at,
      phone: r.phone,
    }));
  }
}
