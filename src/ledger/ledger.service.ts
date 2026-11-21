import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import {
  accounts,
  auditLogs,
  ledgerEntries,
  loyaltyRules,
  members,
  memberPeriodStats,
  outboxEvents,
  pointLots,
  promotionApplications,
  promotions,
  promotionRules,
  purchases,
  redemptionRequests,
  stores,
} from "../database/schema.js";
import { periodEndExclusive, periodOf } from "./period.js";
import {
  checkRedemptionLimits,
  computeAccrualPoints,
  computeCashbackPercent,
  type AccrualParams,
  type BasketLine,
  type RedemptionCapParams,
  type TieredCashbackParams,
} from "./rules-engine.js";

export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;
export type RedemptionRequestRow = typeof redemptionRequests.$inferSelect;

export interface AccrualInput {
  tenantId: string;
  accountId: string;
  memberId: string;
  storeId: string;
  /** NULL for system accruals (MoySklad sale webhooks). */
  employeeId: string | null;
  amountMinor: number;
  externalRef?: string | null;
  purchasedAt?: Date;
  idempotencyKey?: string | null;
  source: "cashier_panel" | "admin_panel" | "system";
}

export interface AccrualResult {
  replay: boolean;
  points: number;
  entry: LedgerEntryDto | null;
}

export interface RedemptionInput {
  tenantId: string;
  accountId: string;
  storeId: string;
  employeeId: string;
  purchaseAmountMinor: number;
  pointsRequested: number;
  /** Basket lines for the minimum-price check, when the cashier entered them. */
  basket?: BasketLine[];
  /** Cap computed from the basket's minimum prices at request creation. */
  minPriceCapPoints?: number | null;
  idempotencyKey?: string | null;
}

export interface AdjustInput {
  tenantId: string;
  accountId: string;
  employeeId: string;
  /** Signed non-zero delta. */
  points: number;
  reason: string;
}

export interface LedgerEntryDto {
  id: string;
  accountId: string;
  entryType: string;
  points: number;
  balanceBefore: number;
  balanceAfter: number;
  storeId: string | null;
  employeeId: string | null;
  source: string;
  purchaseId: string | null;
  redemptionRequestId: string | null;
  relatedEntryId: string | null;
  reason: string | null;
  ruleSnapshot: unknown;
  idempotencyKey: string | null;
  createdAt: Date;
}

/** Default lifetime of an unconfirmed redemption request. */
const REDEMPTION_TTL_MINUTES = 10;

/** Points live until the end of the second month after they were earned. */
export const POINT_LOT_LIFETIME_MONTHS = 2;

/** Entry types whose positive points create an expirable lot. */
const POSITIVE_LOT_ENTRY_TYPES = new Set(["accrual", "import_opening", "adjustment"]);

@Injectable()
export class LedgerService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /* ---------------------------------------------------------------- */
  /* Accrual                                                           */
  /* ---------------------------------------------------------------- */

  async accrue(input: AccrualInput): Promise<AccrualResult> {
    if (input.idempotencyKey) {
      const existing = await this.entryByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        return { replay: true, points: existing.points, entry: toEntryDto(existing) };
      }
    }

    return this.db.transaction(async (tx) => {
      const account = await this.lockAccount(tx, input.accountId, input.tenantId);

      const store = await this.mustStore(tx, input.storeId, input.tenantId);
      void store;

      const rule = await this.activeAccrualRule(tx, input.tenantId);
      if (!rule) {
        throw new UnprocessableEntityException(
          "No active accrual rule configured for this network",
        );
      }
      // An active promotion for this store overrides the base rule
      // (highest priority wins); the applied version is snapshotted.
      const promotion = await this.activeAccrualPromotion(tx, input.tenantId, input.storeId);

      let purchaseId: string | null = null;
      if (input.externalRef) {
        const existingPurchase = await this.findPurchaseByRef(
          tx,
          input.tenantId,
          input.storeId,
          input.externalRef,
        );
        if (existingPurchase) {
          const [existingEntry] = await tx
            .select()
            .from(ledgerEntries)
            .where(
              and(
                eq(ledgerEntries.purchaseId, existingPurchase.id),
                eq(ledgerEntries.entryType, "accrual"),
              ),
            )
            .limit(1);
          if (existingEntry && existingEntry.accountId === input.accountId) {
            return {
              replay: true,
              points: existingEntry.points,
              entry: toEntryDto(existingEntry),
            };
          }
          throw new ConflictException("This receipt has already been used for accrual");
        }
      }

      // Money paid this month moves tiers regardless of which rule pays
      // out, so the stats bump happens before any percent math — but after
      // the replay checks, so a replay never double-counts spend (ADR 0006).
      const stats = await this.bumpPeriodSpend(tx, {
        tenantId: input.tenantId,
        memberId: input.memberId,
        amountMinor: input.amountMinor,
        purchasedAt: input.purchasedAt,
      });

      let points: number;
      const cashbackSnapshot: Record<string, unknown> = {
        period: stats.period,
        spendSoFarMinor: stats.spendMinor,
      };
      if (promotion) {
        points = computeAccrualPoints(
          input.amountMinor,
          promotion.ruleParameters as AccrualParams,
        );
      } else if (rule.ruleType === "tiered_cashback") {
        // Personal percent includes the current purchase: the very purchase
        // that completes a step is already paid out at the higher percent.
        const ruleParams = rule.parameters as TieredCashbackParams;
        const percent = computeCashbackPercent(stats.spendMinor, ruleParams);
        points = computeAccrualPoints(input.amountMinor, {
          ruleType: "accrual_percent",
          percent,
          rounding: ruleParams.rounding,
          maxPointsPerPurchase: ruleParams.maxPointsPerPurchase,
        });
        cashbackSnapshot.cashbackPercent = percent;
      } else {
        points = computeAccrualPoints(input.amountMinor, rule.parameters as AccrualParams);
      }

      if (input.externalRef) {
        const [purchase] = await tx
          .insert(purchases)
          .values({
            tenantId: input.tenantId,
            storeId: input.storeId,
            memberId: input.memberId,
            externalRef: input.externalRef,
            amountMinor: input.amountMinor,
            purchasedAt: input.purchasedAt ?? new Date(),
            recordedBy: input.employeeId,
          })
          .returning();
        purchaseId = purchase.id;
      }

      if (points === 0) {
        return { replay: false, points: 0, entry: null };
      }

      const entry = await this.insertEntry(tx, {
        tenantId: input.tenantId,
        accountId: account.id,
        entryType: "accrual",
        points,
        balanceBefore: account.balancePoints,
        storeId: input.storeId,
        employeeId: input.employeeId,
        source: input.source,
        purchaseId,
        idempotencyKey: input.idempotencyKey ?? null,
        lotEarnedPeriod: stats.period,
        ruleSnapshot: promotion
          ? {
              promotionId: promotion.id,
              title: promotion.title,
              promotionVersion: promotion.version,
              ruleType: "promotion.accrual_percent",
              parameters: promotion.ruleParameters,
              cashback: cashbackSnapshot,
            }
          : {
              ruleId: rule.id,
              name: rule.name,
              version: rule.version,
              parameters: rule.parameters,
              cashback: cashbackSnapshot,
            },
      });

      if (promotion) {
        await tx.insert(promotionApplications).values({
          promotionId: promotion.id,
          promotionVersion: promotion.version,
          ledgerEntryId: entry.id,
          memberId: input.memberId,
        });
      }

      return { replay: false, points, entry: toEntryDto(entry) };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Redemption                                                        */
  /* ---------------------------------------------------------------- */

  async createRedemption(input: RedemptionInput): Promise<RedemptionRequestRow> {
    if (input.idempotencyKey) {
      const [existing] = await this.db
        .select()
        .from(redemptionRequests)
        .where(eq(redemptionRequests.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing) return existing;
    }
    return this.db.transaction((tx) => this.createRedemptionTx(tx, input));
  }

  /** Transactional core — composed with challenge creation by verification. */
  async createRedemptionTx(
    tx: Db,
    input: RedemptionInput,
  ): Promise<RedemptionRequestRow> {
    const account = await this.lockAccount(tx, input.accountId, input.tenantId);
    await this.mustStore(tx, input.storeId, input.tenantId);

    const caps = await this.activeRedemptionCap(tx, input.tenantId);
    const violation = checkRedemptionLimits({
      pointsRequested: input.pointsRequested,
      purchaseAmountMinor: input.purchaseAmountMinor,
      balance: account.balancePoints,
      params: caps?.parameters as RedemptionCapParams | undefined,
      minPriceCap: input.minPriceCapPoints ?? null,
    });
    if (violation === "over_balance") {
      throw new ConflictException("Insufficient balance");
    }
    if (violation) {
      throw new UnprocessableEntityException(
        `Redemption limit violated: ${violation}`,
      );
    }

    const [request] = await tx
      .insert(redemptionRequests)
      .values({
        accountId: account.id,
        tenantId: input.tenantId,
        storeId: input.storeId,
        employeeId: input.employeeId,
        purchaseAmountMinor: input.purchaseAmountMinor,
        pointsRequested: input.pointsRequested,
        basket: (input.basket ?? null) as Record<string, unknown>[] | null,
        minPriceCapPoints: input.minPriceCapPoints ?? null,
        expiresAt: new Date(Date.now() + REDEMPTION_TTL_MINUTES * 60 * 1000),
        idempotencyKey: input.idempotencyKey ?? null,
      })
      .returning();
    return request;
  }

  /**
   * Completes a pending request: re-validates everything under locks and
   * writes the ledger entry. Public wrapper for direct use; the verification
   * module composes completeRedemptionTx with its code check in one tx.
   */
  async completeRedemption(requestId: string): Promise<RedemptionRequestRow> {
    return this.db.transaction((tx) => this.completeRedemptionTx(tx, requestId));
  }

  async completeRedemptionTx(
    tx: Db,
    requestId: string,
  ): Promise<RedemptionRequestRow> {
    const request = await this.lockRequest(tx, requestId);

    if (request.status !== "pending_verification") {
      throw new ConflictException(`Request is ${request.status}, not pending`);
    }
    if (request.expiresAt.getTime() <= Date.now()) {
      await tx
        .update(redemptionRequests)
        .set({ status: "expired", updatedAt: new Date() })
        .where(eq(redemptionRequests.id, requestId));
      throw new ConflictException("Request expired");
    }

    const account = await this.lockAccount(tx, request.accountId, request.tenantId);
    const caps = await this.activeRedemptionCap(tx, request.tenantId);
    const violation = checkRedemptionLimits({
      pointsRequested: request.pointsRequested,
      purchaseAmountMinor: request.purchaseAmountMinor,
      balance: account.balancePoints,
      params: caps?.parameters as RedemptionCapParams | undefined,
      minPriceCap: request.minPriceCapPoints,
    });
    if (violation === "over_balance") {
      throw new ConflictException("Insufficient balance");
    }
    if (violation) {
      throw new UnprocessableEntityException(`Redemption limit violated: ${violation}`);
    }

    await this.insertEntry(tx, {
      tenantId: request.tenantId,
      accountId: account.id,
      entryType: "redemption",
      points: -request.pointsRequested,
      balanceBefore: account.balancePoints,
      storeId: request.storeId,
      employeeId: request.employeeId,
      source: "cashier_panel",
      redemptionRequestId: request.id,
    });

    const [updated] = await tx
      .update(redemptionRequests)
      .set({ status: "confirmed", updatedAt: new Date() })
      .where(eq(redemptionRequests.id, requestId))
      .returning();
    return updated;
  }

  async cancelRedemption(
    requestId: string,
    reason: string | null,
  ): Promise<RedemptionRequestRow> {
    return this.db.transaction(async (tx) => {
      const request = await this.lockRequest(tx, requestId);
      if (request.status !== "pending_verification") {
        throw new ConflictException(`Request is ${request.status}, cannot cancel`);
      }
      const [updated] = await tx
        .update(redemptionRequests)
        .set({ status: "cancelled", cancelReason: reason, updatedAt: new Date() })
        .where(eq(redemptionRequests.id, requestId))
        .returning();
      return updated;
    });
  }

  /** Sweeper: expires overdue pending requests. Returns the affected count. */
  async expireDue(): Promise<number> {
    const rows = await this.db
      .update(redemptionRequests)
      .set({ status: "expired", updatedAt: new Date() })
      .where(
        and(
          eq(redemptionRequests.status, "pending_verification"),
          lte(redemptionRequests.expiresAt, new Date()),
        ),
      )
      .returning({ id: redemptionRequests.id });
    return rows.length;
  }

  /**
   * Expiry sweeper core: burns overdue lots with a single 'expire' entry per
   * account per run (ADR 0007). Idempotent by state — once a lot is expired
   * it holds no points, so a rerun finds nothing to burn.
   */
  async expireDueLots(): Promise<{ accounts: number; pointsExpired: number }> {
    const overdue = await this.db
      .selectDistinct({ accountId: pointLots.accountId })
      .from(pointLots)
      .where(
        and(
          eq(pointLots.status, "active"),
          gt(pointLots.remainingPoints, 0),
          lte(pointLots.expiresAt, new Date()),
        ),
      );

    let accountsAffected = 0;
    let pointsExpired = 0;
    for (const { accountId } of overdue) {
      const burned = await this.db.transaction(async (tx) => {
        const [meta] = await tx
          .select({ tenantId: accounts.tenantId })
          .from(accounts)
          .where(eq(accounts.id, accountId))
          .limit(1);
        if (!meta) return 0;
        const account = await this.lockAccount(tx, accountId, meta.tenantId);
        const lots = await this.selectActiveLotsForUpdate(tx, accountId).then((rows) =>
          rows.filter((lot) => lot.expiresAt.getTime() <= Date.now()),
        );
        if (lots.length === 0) return 0;

        const toBurn = lots.reduce((sum, lot) => sum + lot.remainingPoints, 0);
        const periods = [...new Set(lots.map((lot) => lot.earnedPeriod))].sort();
        const entry = await this.insertEntry(tx, {
          tenantId: account.tenantId,
          accountId: account.id,
          entryType: "expire",
          points: -toBurn,
          balanceBefore: account.balancePoints,
          source: "system",
          reason: `Истёк срок годности баллов (партии ${periods.join(", ")})`,
        });
        for (const lot of lots) {
          await tx
            .update(pointLots)
            .set({
              remainingPoints: 0,
              status: "expired",
              expiredEntryId: entry.id,
              updatedAt: new Date(),
            })
            .where(eq(pointLots.id, lot.id));
        }
        return toBurn;
      });
      if (burned > 0) {
        accountsAffected += 1;
        pointsExpired += burned;
      }
    }
    return { accounts: accountsAffected, pointsExpired };
  }

  async findRequest(requestId: string): Promise<RedemptionRequestRow> {
    const [row] = await this.db
      .select()
      .from(redemptionRequests)
      .where(eq(redemptionRequests.id, requestId))
      .limit(1);
    if (!row) throw new NotFoundException("Redemption request not found");
    return row;
  }

  async findEntry(entryId: string): Promise<LedgerEntryRow> {
    const [row] = await this.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.id, entryId))
      .limit(1);
    if (!row) throw new NotFoundException("Ledger entry not found");
    return row;
  }

  /* ---------------------------------------------------------------- */
  /* Refund and manual adjustment                                      */
  /* ---------------------------------------------------------------- */

  /** Reverses an accrual: compensating negative entry, never deletes. */
  async refundAccrual(
    entryId: string,
    input: { employeeId: string; reason: string },
  ): Promise<LedgerEntryDto> {
    return this.db.transaction(async (tx) => {
      const [entry] = await tx
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.id, entryId))
        .limit(1)
        .for("update");
      if (!entry) throw new NotFoundException("Entry not found");
      if (entry.entryType !== "accrual") {
        throw new UnprocessableEntityException("Only accrual entries can be refunded");
      }

      const [alreadyRefunded] = await tx
        .select({ id: ledgerEntries.id })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.relatedEntryId, entryId),
            eq(ledgerEntries.entryType, "refund"),
          ),
        )
        .limit(1);
      if (alreadyRefunded) {
        throw new ConflictException("Entry already refunded");
      }

      const account = await this.lockAccount(tx, entry.accountId, entry.tenantId);
      if (account.balancePoints < entry.points) {
        throw new ConflictException("Insufficient balance for refund");
      }

      const refund = await this.insertEntry(tx, {
        tenantId: entry.tenantId,
        accountId: account.id,
        entryType: "refund",
        points: -entry.points,
        balanceBefore: account.balancePoints,
        storeId: entry.storeId,
        employeeId: input.employeeId,
        source: "admin_panel",
        relatedEntryId: entry.id,
        reason: input.reason,
      });
      return toEntryDto(refund);
    });
  }

  async adjust(input: AdjustInput): Promise<LedgerEntryDto> {
    if (!Number.isInteger(input.points) || input.points === 0) {
      throw new UnprocessableEntityException("points must be a non-zero integer");
    }
    return this.db.transaction(async (tx) => {
      const account = await this.lockAccount(tx, input.accountId, input.tenantId);
      if (account.balancePoints + input.points < 0) {
        throw new ConflictException("Adjustment would make the balance negative");
      }
      const entry = await this.insertEntry(tx, {
        tenantId: input.tenantId,
        accountId: account.id,
        entryType: "adjustment",
        points: input.points,
        balanceBefore: account.balancePoints,
        employeeId: input.employeeId,
        source: "admin_panel",
        reason: input.reason,
      });
      return toEntryDto(entry);
    });
  }

  /**
   * Opening balance entry for migrations (import_opening). Idempotent per
   * account: a second call reports alreadyExisted without writing.
   */
  async importOpeningTx(
    tx: Db,
    input: {
      tenantId: string;
      accountId: string;
      points: number;
      idempotencyKey: string;
      sourceFile?: string;
    },
  ): Promise<{ entryId: string | null; alreadyExisted: boolean }> {
    if (input.points <= 0) return { entryId: null, alreadyExisted: false };
    const [existing] = await tx
      .select({ id: ledgerEntries.id })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.accountId, input.accountId),
          eq(ledgerEntries.entryType, "import_opening"),
        ),
      )
      .limit(1);
    if (existing) return { entryId: existing.id, alreadyExisted: true };

    const [account] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, input.accountId))
      .limit(1)
      .for("update");
    if (!account) throw new NotFoundException("Account not found");

    const entry = await this.insertEntry(tx, {
      tenantId: input.tenantId,
      accountId: account.id,
      entryType: "import_opening",
      points: input.points,
      balanceBefore: account.balancePoints,
      source: "import",
      reason: input.sourceFile ? `Миграция: ${input.sourceFile}` : "Миграция баланса",
      idempotencyKey: input.idempotencyKey,
    });
    return { entryId: entry.id, alreadyExisted: false };
  }

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  async entriesForAccount(
    accountId: string,
    page: number,
    limit: number,
  ): Promise<{ items: LedgerEntryDto[]; total: number; page: number; limit: number }> {
    const [rows, counted] = await Promise.all([
      this.db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.accountId, accountId))
        .orderBy(desc(ledgerEntries.createdAt))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.accountId, accountId)),
    ]);
    return {
      items: rows.map(toEntryDto),
      total: counted[0]?.count ?? 0,
      page,
      limit,
    };
  }

  /**
   * Reconciliation: every account balance must equal both the sum of its
   * ledger entries (ADR 0005) and the sum of remaining points of its active
   * lots (ADR 0007). Returns mismatches for the admin panel.
   */
  async reconciliation(tenantId: string | null): Promise<{
    accountsChecked: number;
    mismatchCount: number;
    mismatches: { accountId: string; balancePoints: number; ledgerSum: number }[];
    lotsMismatchCount: number;
    lotsMismatches: { accountId: string; balancePoints: number; lotsSum: number }[];
  }> {
    const rows = (await this.db.execute(sql`
      with sums as (
        select account_id, sum(points)::int as s
        from ledger_entries
        ${tenantId ? sql`where tenant_id = ${tenantId}` : sql``}
        group by account_id
      )
      select a.id as account_id, a.balance_points, coalesce(s.s, 0)::int as ledger_sum
      from accounts a
      left join sums s on s.account_id = a.id
      ${tenantId ? sql`where a.tenant_id = ${tenantId}` : sql``}
    `)) as unknown as { rows: { account_id: string; balance_points: number; ledger_sum: number }[] };

    const lotRows = (await this.db.execute(sql`
      with lot_sums as (
        select account_id, sum(remaining_points)::int as s
        from point_lots
        where status = 'active'
        group by account_id
      )
      select a.id as account_id, a.balance_points, coalesce(ls.s, 0)::int as lots_sum
      from accounts a
      left join lot_sums ls on ls.account_id = a.id
      ${tenantId ? sql`where a.tenant_id = ${tenantId}` : sql``}
    `)) as unknown as { rows: { account_id: string; balance_points: number; lots_sum: number }[] };

    const all = rows.rows ?? (rows as unknown as { account_id: string; balance_points: number; ledger_sum: number }[]);
    const mismatches = all
      .filter((r) => r.balance_points !== r.ledger_sum)
      .map((r) => ({
        accountId: r.account_id,
        balancePoints: r.balance_points,
        ledgerSum: r.ledger_sum,
      }));
    const allLots = lotRows.rows ?? (lotRows as unknown as { account_id: string; balance_points: number; lots_sum: number }[]);
    const lotsMismatches = allLots
      .filter((r) => r.balance_points !== r.lots_sum)
      .map((r) => ({
        accountId: r.account_id,
        balancePoints: r.balance_points,
        lotsSum: r.lots_sum,
      }));
    return {
      accountsChecked: all.length,
      mismatchCount: mismatches.length,
      mismatches,
      lotsMismatchCount: lotsMismatches.length,
      lotsMismatches,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private lockAccount(tx: Db, accountId: string, tenantId: string) {
    void tenantId;
    return tx.transaction(async (inner) => {
      const [row] = await inner
        .select({ account: accounts, member: members })
        .from(accounts)
        .innerJoin(members, eq(members.id, accounts.memberId))
        .where(eq(accounts.id, accountId))
        .limit(1)
        .for("update", { of: accounts });
      if (!row) throw new NotFoundException("Account not found");
      if (row.account.status !== "active" || row.member.status !== "active") {
        throw new ConflictException("Member account is blocked");
      }
      return row.account;
    });
  }

  private async mustStore(tx: Db, storeId: string, tenantId: string) {
    const [row] = await tx
      .select()
      .from(stores)
      .where(and(eq(stores.id, storeId), eq(stores.tenantId, tenantId)))
      .limit(1);
    if (!row) throw new NotFoundException("Store not found in this network");
    if (row.status !== "active") {
      throw new ConflictException("Store is closed");
    }
    return row;
  }

  /** Flat or tiered accrual rule — either type may serve as the base rule. */
  private async activeAccrualRule(tx: Db, tenantId: string) {
    const [row] = await tx
      .select()
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          inArray(loyaltyRules.ruleType, ["accrual_percent", "tiered_cashback"]),
          eq(loyaltyRules.status, "active"),
          this.ruleWindow(),
        ),
      )
      .orderBy(loyaltyRules.priority)
      .limit(1);
    return row ?? null;
  }

  /**
   * Adds the purchase to the member's monthly spend aggregate and returns
   * the updated row. Money only: points spent never move tiers (ADR 0006).
   */
  private async bumpPeriodSpend(
    tx: Db,
    input: {
      tenantId: string;
      memberId: string;
      amountMinor: number;
      purchasedAt?: Date;
    },
  ): Promise<{ period: string; spendMinor: number }> {
    const period = periodOf(input.purchasedAt ?? new Date());
    const [row] = await tx
      .insert(memberPeriodStats)
      .values({
        memberId: input.memberId,
        tenantId: input.tenantId,
        period,
        spendMinor: input.amountMinor,
        purchasesCount: 1,
      })
      .onConflictDoUpdate({
        target: [memberPeriodStats.memberId, memberPeriodStats.period],
        set: {
          spendMinor: sql`${memberPeriodStats.spendMinor} + ${input.amountMinor}`,
          purchasesCount: sql`${memberPeriodStats.purchasesCount} + 1`,
          updatedAt: new Date(),
        },
      })
      .returning();
    return { period: row.period, spendMinor: Number(row.spendMinor) };
  }

  /**
   * Active promotion with an accrual_percent rule for the store
   * (promotions without store restrictions apply everywhere).
   */
  private async activeAccrualPromotion(tx: Db, tenantId: string, storeId: string) {
    const [row] = await tx
      .select({
        id: promotions.id,
        title: promotions.title,
        version: promotions.version,
        ruleParameters: promotionRules.parameters,
      })
      .from(promotions)
      .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          eq(promotions.status, "active"),
          eq(promotionRules.ruleType, "accrual_percent"),
          or(isNull(promotions.startsAt), lte(promotions.startsAt, new Date())),
          or(isNull(promotions.endsAt), gte(promotions.endsAt, new Date())),
          sql`(
            not exists (select 1 from promotion_stores ps where ps.promotion_id = ${promotions.id})
            or exists (
              select 1 from promotion_stores ps2
              where ps2.promotion_id = ${promotions.id} and ps2.store_id = ${storeId}
            )
          )`,
        ),
      )
      .orderBy(promotions.priority)
      .limit(1);
    return row ?? null;
  }

  private async activeRedemptionCap(tx: Db, tenantId: string) {
    const [row] = await tx
      .select()
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          eq(loyaltyRules.ruleType, "redemption_cap"),
          eq(loyaltyRules.status, "active"),
          this.ruleWindow(),
        ),
      )
      .orderBy(loyaltyRules.priority)
      .limit(1);
    return row ?? null;
  }

  private ruleWindow() {
    const now = new Date();
    return and(
      or(isNull(loyaltyRules.validFrom), lte(loyaltyRules.validFrom, now)),
      or(isNull(loyaltyRules.validTo), gte(loyaltyRules.validTo, now)),
    );
  }

  private lockRequest(tx: Db, requestId: string) {
    return tx.transaction(async (inner) => {
      const [row] = await inner
        .select()
        .from(redemptionRequests)
        .where(eq(redemptionRequests.id, requestId))
        .limit(1)
        .for("update");
      if (!row) throw new NotFoundException("Redemption request not found");
      return row;
    });
  }

  /** Writes the entry, moves the balance, records audit + outbox atomically. */
  private async insertEntry(
    tx: Db,
    values: {
      tenantId: string;
      accountId: string;
      entryType: LedgerEntryRow["entryType"];
      points: number;
      balanceBefore: number;
      storeId?: string | null;
      employeeId?: string | null;
      source: LedgerEntryRow["source"];
      purchaseId?: string | null;
      redemptionRequestId?: string | null;
      relatedEntryId?: string | null;
      reason?: string | null;
      idempotencyKey?: string | null;
      ruleSnapshot?: unknown;
      /** Earned period for the lot of a positive entry ('YYYY-MM'). */
      lotEarnedPeriod?: string | null;
    },
  ): Promise<LedgerEntryRow> {
    const balanceAfter = values.balanceBefore + values.points;

    const [entry] = await tx
      .insert(ledgerEntries)
      .values({
        tenantId: values.tenantId,
        accountId: values.accountId,
        entryType: values.entryType,
        points: values.points,
        balanceBefore: values.balanceBefore,
        balanceAfter,
        storeId: values.storeId ?? null,
        employeeId: values.employeeId ?? null,
        source: values.source,
        purchaseId: values.purchaseId ?? null,
        redemptionRequestId: values.redemptionRequestId ?? null,
        relatedEntryId: values.relatedEntryId ?? null,
        reason: values.reason ?? null,
        ruleSnapshot: (values.ruleSnapshot ?? null) as Record<string, unknown> | null,
        idempotencyKey: values.idempotencyKey ?? null,
      })
      .returning();

    await tx
      .update(accounts)
      .set({ balancePoints: balanceAfter, updatedAt: new Date() })
      .where(eq(accounts.id, values.accountId));

    await tx.insert(auditLogs).values({
      tenantId: values.tenantId,
      actorType: values.employeeId ? "employee" : "system",
      actorId: values.employeeId ?? null,
      action: `ledger.${values.entryType}`,
      entityType: "ledger_entry",
      entityId: entry.id,
      details: {
        points: values.points,
        balanceAfter,
        reason: values.reason ?? null,
      } as Record<string, unknown>,
    });

    await tx.insert(outboxEvents).values({
      eventType: `points.${values.entryType}`,
      payload: {
        accountId: values.accountId,
        entryId: entry.id,
        points: values.points,
        balanceAfter,
      } as Record<string, unknown>,
    });

    // Point lots (ADR 0007): the balance must always equal the sum of
    // remaining points across active lots, maintained in the same tx.
    if (values.points > 0 && POSITIVE_LOT_ENTRY_TYPES.has(values.entryType)) {
      await this.createLotForEntry(tx, entry, values.points, values.lotEarnedPeriod);
    } else if (values.points < 0 && values.entryType !== "expire") {
      // 'expire' entries burn their lots inside expireDueLots itself.
      if (values.entryType === "refund" && values.relatedEntryId) {
        await this.consumeSourceLotThenFifo(
          tx,
          values.accountId,
          values.relatedEntryId,
          -values.points,
        );
      } else {
        await this.consumeLotsFifo(tx, values.accountId, -values.points);
      }
    }

    return entry;
  }

  /* ---------------------------------------------------------------- */
  /* Point lots (ADR 0007)                                             */
  /* ---------------------------------------------------------------- */

  /** Creates the expirable lot backing a positive entry. */
  private async createLotForEntry(
    tx: Db,
    entry: LedgerEntryRow,
    points: number,
    earnedPeriod?: string | null,
  ): Promise<void> {
    const period = earnedPeriod ?? periodOf(entry.createdAt);
    await tx.insert(pointLots).values({
      tenantId: entry.tenantId,
      accountId: entry.accountId,
      sourceEntryId: entry.id,
      earnedPeriod: period,
      expiresAt: periodEndExclusive(period, POINT_LOT_LIFETIME_MONTHS),
      originalPoints: points,
      remainingPoints: points,
    });
  }

  /**
   * Spends points from the account's active lots, oldest expiry first
   * (FIFO). Throws when the lots cannot cover the spend — the invariant
   * "balance = Σ remaining" must never silently break.
   */
  private async consumeLotsFifo(tx: Db, accountId: string, points: number): Promise<void> {
    let left = points;
    const lots = await this.selectActiveLotsForUpdate(tx, accountId);
    const available = lots.reduce((sum, lot) => sum + lot.remainingPoints, 0);
    if (available < left) {
      throw new ConflictException("Point lots are out of sync with the balance");
    }
    for (const lot of lots) {
      if (left === 0) break;
      const take = Math.min(lot.remainingPoints, left);
      left -= take;
      await tx
        .update(pointLots)
        .set({ remainingPoints: lot.remainingPoints - take, updatedAt: new Date() })
        .where(eq(pointLots.id, lot.id));
    }
  }

  /**
   * A refund first gives back what it can from the refunded entry's own lot
   * (it may be partially spent or already expired), then FIFO for the rest.
   */
  private async consumeSourceLotThenFifo(
    tx: Db,
    accountId: string,
    sourceEntryId: string,
    points: number,
  ): Promise<void> {
    let left = points;
    const [lot] = await tx
      .select()
      .from(pointLots)
      .where(eq(pointLots.sourceEntryId, sourceEntryId))
      .limit(1)
      .for("update");
    if (lot && lot.status === "active" && lot.remainingPoints > 0) {
      const take = Math.min(lot.remainingPoints, left);
      left -= take;
      await tx
        .update(pointLots)
        .set({ remainingPoints: lot.remainingPoints - take, updatedAt: new Date() })
        .where(eq(pointLots.id, lot.id));
    }
    if (left > 0) await this.consumeLotsFifo(tx, accountId, left);
  }

  private selectActiveLotsForUpdate(tx: Db, accountId: string) {
    return tx
      .select()
      .from(pointLots)
      .where(
        and(
          eq(pointLots.accountId, accountId),
          eq(pointLots.status, "active"),
          gt(pointLots.remainingPoints, 0),
        ),
      )
      .orderBy(asc(pointLots.expiresAt), asc(pointLots.createdAt))
      .for("update");
  }

  private async entryByIdempotencyKey(key: string): Promise<LedgerEntryRow | undefined> {
    const [row] = await this.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.idempotencyKey, key))
      .limit(1);
    return row;
  }

  private async findPurchaseByRef(
    tx: Db,
    tenantId: string,
    storeId: string,
    externalRef: string,
  ) {
    const [row] = await tx
      .select()
      .from(purchases)
      .where(
        and(
          eq(purchases.tenantId, tenantId),
          eq(purchases.storeId, storeId),
          eq(purchases.externalRef, externalRef),
        ),
      )
      .limit(1);
    return row ?? null;
  }
}

function toEntryDto(row: LedgerEntryRow): LedgerEntryDto {
  return {
    id: row.id,
    accountId: row.accountId,
    entryType: row.entryType,
    points: row.points,
    balanceBefore: row.balanceBefore,
    balanceAfter: row.balanceAfter,
    storeId: row.storeId,
    employeeId: row.employeeId,
    source: row.source,
    purchaseId: row.purchaseId,
    redemptionRequestId: row.redemptionRequestId,
    relatedEntryId: row.relatedEntryId,
    reason: row.reason,
    ruleSnapshot: row.ruleSnapshot,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt,
  };
}
