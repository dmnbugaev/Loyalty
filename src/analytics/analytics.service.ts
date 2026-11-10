import { Inject, Injectable } from "@nestjs/common";
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { accounts, ledgerEntries, members, promotions } from "../database/schema.js";
import { PromotionsService } from "../promotions/promotions.service.js";

export interface AnalyticsRange {
  from: Date;
  to: Date;
}

/**
 * All metrics are computed from real ledger/member data — no placeholders.
 * Revenue and average ticket are intentionally absent: without complete
 * sales data they cannot be computed honestly (spec §15).
 */
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly promotionsService: PromotionsService,
  ) {}

  async overview(tenantId: string | null, range: AnalyticsRange) {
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
        this.promotionsService.slotsReport(),
      ]);

    const recentEntries = await this.recentEntries(tenantId);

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
      slots: { max: slots.max, used: slots.used },
      recentEntries,
    };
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
