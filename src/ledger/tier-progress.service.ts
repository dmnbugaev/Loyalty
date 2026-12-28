import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq, gt } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { loyaltyRules, memberPeriodStats, members, pointLots } from "../database/schema.js";
import { periodOf, previousPeriod } from "./period.js";
import {
  cashbackStepProgress,
  computeCashbackPercent,
  tierFromSpend,
  type TieredCashbackParams,
} from "./rules-engine.js";

export interface ExpiryMonth {
  earnedPeriod: string;
  points: number;
  expiresAt: Date;
}

export interface TierProgress {
  /** Tier by the previous month's spend — what the member is shown now. */
  tier: { key: string; name: string } | null;
  /** Live cashback state for the running month. Client-safe: no amounts. */
  cashback: { percent: number; nextStepProgress: number | null } | null;
  /** Admin-set fixed percent override (members.fixed_cashback_percent). */
  fixedCashbackPercent: number | null;
  /** Active lots grouped by earned month, soonest expiry first. */
  expiry: ExpiryMonth[];
  /** Spend of the running month, kopecks — for admin surfaces only. */
  monthSpendMinor: number;
  /** Spend of the previous month, kopecks — what the tier is based on. */
  previousMonthSpendMinor: number;
}

/**
 * Tier/cashback/expiry view for a member (ADR 0006/0007). Everything is
 * computed on the fly from the monthly stats and the point lots; the tier
 * shown today reflects last month's spend, the percent reflects the
 * running month. Amounts are stripped for client-facing surfaces — the
 * customer sees percents and a progress bar, never "spend X more".
 */
@Injectable()
export class TierProgressService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async forAccount(tenantId: string, memberId: string, accountId: string): Promise<TierProgress> {
    const period = periodOf(new Date());
    const previous = previousPeriod(period);

    const [currentStats, previousStats, ruleRow, lots, memberRow] = await Promise.all([
      this.db
        .select({ spendMinor: memberPeriodStats.spendMinor })
        .from(memberPeriodStats)
        .where(and(eq(memberPeriodStats.memberId, memberId), eq(memberPeriodStats.period, period)))
        .limit(1),
      this.db
        .select({ spendMinor: memberPeriodStats.spendMinor })
        .from(memberPeriodStats)
        .where(
          and(eq(memberPeriodStats.memberId, memberId), eq(memberPeriodStats.period, previous)),
        )
        .limit(1),
      this.db
        .select({ parameters: loyaltyRules.parameters })
        .from(loyaltyRules)
        .where(
          and(
            eq(loyaltyRules.tenantId, tenantId),
            eq(loyaltyRules.ruleType, "tiered_cashback"),
            eq(loyaltyRules.status, "active"),
          ),
        )
        .orderBy(loyaltyRules.priority)
        .limit(1),
      this.db
        .select({
          earnedPeriod: pointLots.earnedPeriod,
          points: pointLots.remainingPoints,
          expiresAt: pointLots.expiresAt,
        })
        .from(pointLots)
        .where(
          and(
            eq(pointLots.accountId, accountId),
            eq(pointLots.status, "active"),
            gt(pointLots.remainingPoints, 0),
          ),
        )
        .orderBy(asc(pointLots.expiresAt)),
      this.db
        .select({ fixedCashbackPercent: members.fixedCashbackPercent })
        .from(members)
        .where(eq(members.id, memberId))
        .limit(1),
    ]);

    const monthSpendMinor = Number(currentStats[0]?.spendMinor ?? 0);
    const previousMonthSpendMinor = Number(previousStats[0]?.spendMinor ?? 0);
    const fixedCashbackPercent = memberRow[0]?.fixedCashbackPercent ?? null;

    let tier: TierProgress["tier"] = null;
    let cashback: TierProgress["cashback"] = null;
    const params = ruleRow[0]?.parameters as TieredCashbackParams | undefined;
    if (params) {
      const resolved = tierFromSpend(previousMonthSpendMinor, params.tiers);
      tier = resolved ? { key: resolved.key, name: resolved.name } : null;
      if (fixedCashbackPercent !== null) {
        // Fixed override: no step progress — nothing to grow towards.
        cashback = { percent: fixedCashbackPercent, nextStepProgress: null };
      } else {
        cashback = {
          percent: computeCashbackPercent(monthSpendMinor, params),
          nextStepProgress: cashbackStepProgress(monthSpendMinor, params),
        };
      }
    }

    const byMonth = new Map<string, ExpiryMonth>();
    for (const lot of lots) {
      const row = byMonth.get(lot.earnedPeriod) ?? {
        earnedPeriod: lot.earnedPeriod,
        points: 0,
        expiresAt: lot.expiresAt,
      };
      row.points += lot.points;
      byMonth.set(lot.earnedPeriod, row);
    }

    return {
      tier,
      cashback,
      fixedCashbackPercent,
      expiry: [...byMonth.values()],
      monthSpendMinor,
      previousMonthSpendMinor,
    };
  }

  /** Client-safe projection: percents and dates only, never amounts. */
  static forClient(progress: TierProgress): {
    tier: { key: string; name: string } | null;
    cashback: { percent: number; nextStepProgress: number | null } | null;
    expiry: ExpiryMonth[];
  } {
    return { tier: progress.tier, cashback: progress.cashback, expiry: progress.expiry };
  }
}
