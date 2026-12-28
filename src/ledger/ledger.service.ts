import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import { uniqueViolationConstraint } from '../common/pg-errors.js';
import { Logger } from '@nestjs/common';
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
  promotionCombinations,
  promotions,
  promotionRules,
  purchaseRefunds,
  purchases,
  redemptionRequests,
  stores,
} from '../database/schema.js';
import { periodEndExclusive, periodOf } from './period.js';
import {
  selectStackablePromotions,
  type StackCandidate,
} from '../promotions/promotion-combination.js';
import {
  matchesReceiptConditions,
  parseConditions,
  parsePerMemberLimit,
  zonedWindowStart,
  type ReceiptItem,
} from '../promotions/promotion-conditions.js';
import {
  checkRedemptionLimits,
  clampCashbackPercent,
  computeAccrualPoints,
  computeCashbackPercent,
  isValidAccrualFixedParams,
  isValidAccrualParams,
  type AccrualFixedParams,
  type AccrualParams,
  type BasketLine,
  type RedemptionCapParams,
  type TieredCashbackParams,
  type WelcomeBonusParams,
} from './rules-engine.js';

export type LedgerEntryRow = typeof ledgerEntries.$inferSelect;
export type RedemptionRequestRow = typeof redemptionRequests.$inferSelect;
type RejectedPromotionRule = {
  id: string;
  title: string;
  version: number;
  ruleParameters: unknown;
  reason?: string;
};

export interface AccrualInput {
  tenantId: string;
  accountId: string;
  memberId: string;
  storeId: string;
  /** NULL for system accruals (MoySklad sale webhooks). */
  employeeId: string | null;
  amountMinor: number;
  externalRef?: string | null;
  /** Basket lines recorded with the purchase, for product refunds. */
  basket?: BasketLine[] | null;
  /**
   * Receipt lines by MoySklad product id — the position data the promotion
   * conditions (ADR 0023) match against; null = unknown (product-conditional
   * promotions then do not apply).
   */
  items?: ReceiptItem[] | null;
  /** Confirmed redemption of the same sale; linked to the new purchase. */
  redemptionRequestId?: string | null;
  /**
   * A receipt that redeemed points earns nothing (ADR 0028): the purchase,
   * the monthly-spend bump and the redemption link are still recorded, but
   * no accrual rule or promotion runs and no ledger entry is written.
   */
  skipAccrual?: boolean;
  purchasedAt?: Date;
  idempotencyKey?: string | null;
  source: 'cashier_panel' | 'admin_panel' | 'system';
}

export interface AccrualResult {
  replay: boolean;
  points: number;
  entry: LedgerEntryDto | null;
}

/** Read-only accrual estimate for the cashier preview (no ledger writes). */
export interface AccrualPreview {
  /** "promotion" when active promotions override the base rule, else "rule". */
  source: 'promotion' | 'rule';
  points: number;
  ruleType:
    | 'promotion.accrual_percent'
    | 'promotion.accrual_fixed'
    | 'tiered_cashback'
    | 'accrual_percent';
  /** True when stacked promotions were capped at 100% of the purchase (ADR 0011). */
  capped: boolean;
  promotions: {
    promotionId: string;
    title: string;
    /** Whole-receipt percent contribution (0 for fixed-point promotions). */
    percent: number;
    /** Fixed-point contribution (0 for percent promotions, ADR 0023). */
    fixedPoints: number;
    /** Expiry override in days when the promotion carries one (ADR 0023). */
    expiresAfterDays: number | null;
    points: number;
  }[];
  /** Effective whole-receipt percent (tiered incl. the current purchase,
   * plain accrual percent); null when promotions override the base rule. */
  percent: number | null;
  /** The tiered percent — same value as `percent`, null otherwise. */
  cashbackPercent: number | null;
}

export interface RedemptionInput {
  tenantId: string;
  accountId: string;
  storeId: string;
  /** Null for system redemptions (MoySklad POS via Loyalty API). */
  employeeId: string | null;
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
  /**
   * Deterministic key for scripted corrections: a retried or concurrent
   * request replays the existing entry instead of applying the delta twice.
   */
  idempotencyKey?: string | null;
  /**
   * Lot burn override for positive adjustments (ADR 0023): campaign accruals
   * with their own expiry, e.g. 90 days instead of the global lot policy.
   */
  expiresAt?: Date | null;
}

/** Basket line persisted on a purchase (see purchases.basket). */
export interface StoredBasketLine {
  productId: string;
  qty: number;
  unitPriceMinor: number;
}

/** A member's purchase with its refund state, for the РМК refund picker. */
export interface PurchaseDto {
  id: string;
  purchasedAt: Date;
  storeId: string;
  storeName: string;
  storeCity: string;
  externalRef: string | null;
  amountMinor: number;
  accruedPoints: number;
  spentPoints: number;
  refundedAmountMinor: number;
  refundedPoints: number;
  returnedPoints: number;
  refundablePoints: number;
  refundableAmountMinor: number;
  basket: StoredBasketLine[] | null;
  /** Units already returned per product (product refunds so far). */
  returnedQty: Record<string, number>;
}

export interface RefundPurchaseInput {
  /** Null for the system-driven flows (MoySklad return webhook). */
  employeeId: string | null;
  /** Money to return, kopecks; mutually exclusive with lines. */
  amountMinor?: number;
  lines?: { productId: string; qty: number }[];
  reason: string;
  source: 'cashier_panel' | 'admin_panel';
}

export interface RefundPurchaseResult {
  refund: {
    id: string;
    amountMinor: number;
    pointsReversed: number;
    pointsReturned: number;
    lines: { productId: string; qty: number }[] | null;
    createdAt: Date;
  };
  entries: LedgerEntryDto[];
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
const POSITIVE_LOT_ENTRY_TYPES = new Set([
  'accrual',
  'import_opening',
  'adjustment',
]);

@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  /* ---------------------------------------------------------------- */
  /* Accrual                                                           */
  /* ---------------------------------------------------------------- */

  async accrue(input: AccrualInput): Promise<AccrualResult> {
    try {
      return await this.runAccrualTx(input);
    } catch (error) {
      // A same-key race with a sale of ANOTHER account never serializes on
      // this account's lock, so the partial unique index is the last line of
      // defence: translate its rejection into an honest replay/conflict
      // instead of a 500.
      if (
        input.idempotencyKey &&
        uniqueViolationConstraint(error) === 'ledger_entries_idempotency_key'
      ) {
        const existing = await this.entryByIdempotencyKey(input.idempotencyKey);
        if (existing && existing.accountId === input.accountId) {
          return {
            replay: true,
            points: existing.points,
            entry: toEntryDto(existing),
          };
        }
        throw new ConflictException(
          'Idempotency key was already used for another account',
        );
      }
      throw error;
    }
  }

  private async runAccrualTx(input: AccrualInput): Promise<AccrualResult> {
    return this.db.transaction(async (tx) => {
      const account = await this.lockAccount(
        tx,
        input.accountId,
        input.tenantId,
      );

      // Idempotent replay INSIDE the account lock: concurrent retries of the
      // same logical sale serialize on the account row, so the later one
      // finds the committed entry here instead of dying on the unique index.
      if (input.idempotencyKey) {
        const existing = await this.entryByIdempotencyKey(
          input.idempotencyKey,
          tx,
        );
        if (existing) {
          if (existing.accountId !== input.accountId) {
            throw new ConflictException(
              'Idempotency key was already used for another account',
            );
          }
          return {
            replay: true,
            points: existing.points,
            entry: toEntryDto(existing),
          };
        }
      }

      const store = await this.mustStore(tx, input.storeId, input.tenantId);
      void store;

      let purchaseId: string | null = null;
      if (input.externalRef) {
        const existingPurchase = await this.findPurchaseByRef(
          tx,
          input.tenantId,
          input.storeId,
          input.externalRef,
        );
        if (existingPurchase) {
          if (existingPurchase.memberId !== input.memberId) {
            throw new ConflictException(
              'This receipt has already been used for accrual',
            );
          }
          const [existingEntry] = await tx
            .select()
            .from(ledgerEntries)
            .where(
              and(
                eq(ledgerEntries.purchaseId, existingPurchase.id),
                eq(ledgerEntries.entryType, 'accrual'),
              ),
            )
            .limit(1);
          if (existingEntry) {
            return {
              replay: true,
              points: existingEntry.points,
              entry: toEntryDto(existingEntry),
            };
          }
          // A committed sale whose points rounded to zero wrote no entry —
          // its replay is an honest zero, not a receipt conflict.
          return { replay: true, points: 0, entry: null };
        }
      }

      // Money paid this month moves tiers regardless of which rule pays
      // out, so the stats bump happens before any percent math — but after
      // the replay checks, so a replay never double-counts spend (ADR 0006).
      // A no-earn redemption receipt bumps it too: its money part is real
      // money (ADR 0028, owner call 2026-12-27).
      const stats = await this.bumpPeriodSpend(tx, {
        tenantId: input.tenantId,
        memberId: input.memberId,
        amountMinor: input.amountMinor,
        purchasedAt: input.purchasedAt,
      });

      // A purchase row backs every refundable sale: receipt-numbered ones
      // always, and cashier-station sales even without a receipt (basket or
      // a linked redemption keep the purchase addressable, РМК parity).
      // Written before the earn math so a no-earn redemption receipt
      // (skipAccrual, ADR 0028) still gets one.
      const wantPurchase =
        Boolean(input.externalRef) ||
        Boolean(input.basket?.length) ||
        Boolean(input.redemptionRequestId);
      if (wantPurchase) {
        const [purchase] = await tx
          .insert(purchases)
          .values({
            tenantId: input.tenantId,
            storeId: input.storeId,
            memberId: input.memberId,
            externalRef: input.externalRef ?? null,
            amountMinor: input.amountMinor,
            basket: (input.basket ?? null) as Record<string, unknown>[] | null,
            purchasedAt: input.purchasedAt ?? new Date(),
            recordedBy: input.employeeId,
          })
          .returning();
        purchaseId = purchase.id;
      }

      if (input.redemptionRequestId && purchaseId) {
        await this.linkRedemptionToPurchase(
          tx,
          input.tenantId,
          input.accountId,
          input.storeId,
          input.redemptionRequestId,
          purchaseId,
        );
      }

      // A receipt that redeemed points earns nothing (ADR 0028): no accrual
      // rule, no promotion selection, no ledger entry — the sale above is
      // recorded by the purchase row and the redemption link alone.
      if (input.skipAccrual) {
        return { replay: false, points: 0, entry: null };
      }

      const rule = await this.activeAccrualRule(tx, input.tenantId);
      if (!rule) {
        throw new UnprocessableEntityException(
          'No active accrual rule configured for this network',
        );
      }
      // Active promotions for this store override the base rule. They apply
      // in priority order and stack only per their combination modes
      // (ADR 0011); the applied versions are snapshotted.
      const rejectedPromotions: RejectedPromotionRule[] = [];
      const stacked = await this.applicableAccrualPromotions(
        tx,
        input.tenantId,
        input.storeId,
        input.purchasedAt ?? new Date(),
        rejectedPromotions,
        { memberId: input.memberId, items: input.items ?? null },
      );
      await this.recordRejectedPromotionRules(
        tx,
        input.tenantId,
        rejectedPromotions,
      );

      let points: number;
      const cashbackSnapshot: Record<string, unknown> = {
        period: stats.period,
        spendSoFarMinor: stats.spendMinor,
      };
      // Personal fixed cashback (admin-set override): replaces the tiered
      // percent everywhere the base rule computes it; promotions still take
      // over when one applies.
      const fixedCashbackPercent = await this.fixedCashbackPercent(
        tx,
        input.memberId,
      );
      if (fixedCashbackPercent !== null)
        cashbackSnapshot.fixedCashbackPercent = fixedCashbackPercent;
      // Each stacked promotion computes its own points (its own rounding and
      // cap for percents, a fixed grant for accrual_fixed — ADR 0023). The
      // percent sum may never exceed 100% of the purchase amount — with
      // 1 point = 1 ₽ = 100 kopecks that is amountMinor / 100 (ADR 0011);
      // fixed-point grants are absolute and sit on top of that cap.
      const stackedPoints = stacked.map((promotion) => ({
        promotion,
        isFixed: (promotion as { ruleType?: string }).ruleType === 'accrual_fixed',
        points:
          (promotion as { ruleType?: string }).ruleType === 'accrual_fixed'
            ? (promotion.ruleParameters as AccrualFixedParams).points
            : computeAccrualPoints(
                input.amountMinor,
                promotion.ruleParameters as AccrualParams,
              ),
      }));
      if (stacked.length > 0) {
        const amountCap = Math.floor(input.amountMinor / 100);
        const percentTotal = stackedPoints
          .filter((row) => !row.isFixed)
          .reduce((sum, row) => sum + row.points, 0);
        const fixedTotal = stackedPoints
          .filter((row) => row.isFixed)
          .reduce((sum, row) => sum + row.points, 0);
        points = Math.min(percentTotal, amountCap) + fixedTotal;
      } else if (rule.ruleType === 'tiered_cashback') {
        // Personal percent includes the current purchase: the very purchase
        // that completes a step is already paid out at the higher percent.
        const ruleParams = rule.parameters as TieredCashbackParams;
        const percent =
          fixedCashbackPercent ?? computeCashbackPercent(stats.spendMinor, ruleParams);
        points = computeAccrualPoints(input.amountMinor, {
          ruleType: 'accrual_percent',
          percent,
          rounding: ruleParams.rounding,
          maxPointsPerPurchase: ruleParams.maxPointsPerPurchase,
        });
        cashbackSnapshot.cashbackPercent = percent;
      } else {
        const params = rule.parameters as AccrualParams;
        points = computeAccrualPoints(input.amountMinor, {
          ...params,
          percent:
            fixedCashbackPercent ?? clampCashbackPercent(params.percent),
        });
        cashbackSnapshot.cashbackPercent =
          fixedCashbackPercent ?? clampCashbackPercent(params.percent);
      }

      if (points === 0) {
        return { replay: false, points: 0, entry: null };
      }

      // Promotions may shorten the lot lifetime (ADR 0023, accrual_fixed
      // expiresAfterDays): the strictest override wins, one entry carries
      // one lot.
      const expiryDays = stackedPoints
        .filter((row) => row.isFixed)
        .map(
          (row) =>
            (row.promotion.ruleParameters as AccrualFixedParams)
              .expiresAfterDays,
        )
        .filter((days): days is number => typeof days === 'number' && days >= 1);
      const lotExpiresAt =
        expiryDays.length > 0
          ? new Date(
              (input.purchasedAt ?? new Date()).getTime() +
                Math.min(...expiryDays) * 24 * 60 * 60 * 1000,
            )
          : null;

      const entry = await this.insertEntry(tx, {
        tenantId: input.tenantId,
        accountId: account.id,
        entryType: 'accrual',
        points,
        balanceBefore: account.balancePoints,
        storeId: input.storeId,
        employeeId: input.employeeId,
        source: input.source,
        purchaseId,
        idempotencyKey: input.idempotencyKey ?? null,
        lotEarnedPeriod: stats.period,
        lotExpiresAt,
        ruleSnapshot:
          stacked.length > 0
            ? {
                ruleType: stackedPoints.some((row) => row.isFixed)
                  ? 'promotion.accrual_fixed'
                  : 'promotion.accrual_percent',
                promotions: stackedPoints.map(
                  ({ promotion, points: promotionPoints }) => ({
                    promotionId: promotion.id,
                    title: promotion.title,
                    promotionVersion: promotion.version,
                    parameters: promotion.ruleParameters,
                    points: promotionPoints,
                  }),
                ),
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

      if (stacked.length > 0) {
        await tx.insert(promotionApplications).values(
          stacked.map((promotion) => ({
            promotionId: promotion.id,
            promotionVersion: promotion.version,
            ledgerEntryId: entry.id,
            memberId: input.memberId,
          })),
        );
        await tx
          .insert(auditLogs)
          .values(
            stackedPoints.map(({ promotion, points: promotionPoints }) => ({
              tenantId: input.tenantId,
              actorType: input.employeeId
                ? ('employee' as const)
                : ('system' as const),
              actorId: input.employeeId,
              action: 'promotion.accrual_applied',
              entityType: 'promotion',
              entityId: promotion.id,
              eventKey: `promotion.accrual_applied:${entry.id}:${promotion.id}`,
              details: {
                promotionVersion: promotion.version,
                ledgerEntryId: entry.id,
                purchaseId,
                memberId: input.memberId,
                storeId: input.storeId,
                amountMinor: input.amountMinor,
                points: promotionPoints,
                totalEntryPoints: points,
                parameters: promotion.ruleParameters,
              } as Record<string, unknown>,
            })),
          )
          .onConflictDoNothing({
            target: auditLogs.eventKey,
            where: sql`${auditLogs.eventKey} is not null`,
          });
      }

      return { replay: false, points, entry: toEntryDto(entry) };
    });
  }

  /**
   * What `accrue` would pay for this sale, computed without writing anything
   * (cashier preview). Mirrors the accrue math exactly: active promotions
   * override the base rule and stack per ADR 0011; the tiered percent
   * includes the current purchase (the bump is simulated, not persisted).
   */
  async previewAccrual(input: {
    tenantId: string;
    memberId: string;
    storeId: string;
    amountMinor: number;
    items?: ReceiptItem[] | null;
  }): Promise<AccrualPreview> {
    return this.db.transaction(async (tx) => {
      await this.mustStore(tx, input.storeId, input.tenantId);
      const rule = await this.activeAccrualRule(tx, input.tenantId);
      if (!rule) {
        throw new UnprocessableEntityException(
          'No active accrual rule configured for this network',
        );
      }
      const stacked = await this.applicableAccrualPromotions(
        tx,
        input.tenantId,
        input.storeId,
        new Date(),
        undefined,
        { memberId: input.memberId, items: input.items ?? null },
      );
      if (stacked.length > 0) {
        const rows = stacked.map((promotion) => {
          const isFixed =
            (promotion as { ruleType?: string }).ruleType === 'accrual_fixed';
          return {
            promotion,
            isFixed,
            points: isFixed
              ? (promotion.ruleParameters as AccrualFixedParams).points
              : computeAccrualPoints(
                  input.amountMinor,
                  promotion.ruleParameters as AccrualParams,
                ),
            expiresAfterDays: isFixed
              ? ((promotion.ruleParameters as AccrualFixedParams)
                  .expiresAfterDays ?? null)
              : null,
          };
        });
        const amountCap = Math.floor(input.amountMinor / 100);
        const percentSum = rows
          .filter((row) => !row.isFixed)
          .reduce((sum, row) => sum + row.points, 0);
        const fixedSum = rows
          .filter((row) => row.isFixed)
          .reduce((sum, row) => sum + row.points, 0);
        return {
          source: 'promotion' as const,
          points: Math.min(percentSum, amountCap) + fixedSum,
          ruleType: rows.some((row) => row.isFixed)
            ? ('promotion.accrual_fixed' as const)
            : ('promotion.accrual_percent' as const),
          capped: percentSum > amountCap,
          promotions: rows.map(({ promotion, points, isFixed, expiresAfterDays }) => ({
            promotionId: promotion.id,
            title: promotion.title,
            percent: isFixed
              ? 0
              : ((promotion.ruleParameters as AccrualParams).percent ?? 0),
            fixedPoints: isFixed
              ? (promotion.ruleParameters as AccrualFixedParams).points
              : 0,
            expiresAfterDays,
            points,
          })),
          percent: null,
          cashbackPercent: null,
        };
      }
      if (rule.ruleType === 'tiered_cashback') {
        const ruleParams = rule.parameters as TieredCashbackParams;
        const fixedCashbackPercent = await this.fixedCashbackPercent(
          tx,
          input.memberId,
        );
        const percent =
          fixedCashbackPercent ??
          computeCashbackPercent(
            (await this.peekPeriodSpend(tx, input.memberId)) +
              input.amountMinor,
            ruleParams,
          );
        const points = computeAccrualPoints(input.amountMinor, {
          ruleType: 'accrual_percent',
          percent,
          rounding: ruleParams.rounding,
          maxPointsPerPurchase: ruleParams.maxPointsPerPurchase,
        });
        return {
          source: 'rule' as const,
          points,
          ruleType: 'tiered_cashback',
          capped: false,
          promotions: [],
          percent,
          cashbackPercent: percent,
        };
      }
      const params = rule.parameters as AccrualParams;
      const percent =
        (await this.fixedCashbackPercent(tx, input.memberId)) ??
        clampCashbackPercent(params.percent);
      const points = computeAccrualPoints(input.amountMinor, {
        ...params,
        percent,
      });
      return {
        source: 'rule' as const,
        points,
        ruleType: 'accrual_percent',
        capped: false,
        promotions: [],
        percent,
        cashbackPercent: null,
      };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Redemption                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * Welcome bonus (Teyca parity, ADR 0009): points granted once when a
   * member is created manually — a cashier or an admin registering the
   * buyer. Imports and webhook auto-registration never trigger it. The
   * points land as a normal lot-backed accrual (3-month expiry, ADR 0007),
   * idempotent per member.
   */
  async welcomeAccrual(
    tenantId: string,
    memberId: string,
  ): Promise<{ granted: number; entryId: string | null }> {
    const idempotencyKey = `welcome:${tenantId}:${memberId}`;
    const existing = await this.entryByIdempotencyKey(idempotencyKey);
    if (existing) return { granted: 0, entryId: existing.id };

    const rule = await this.activeWelcomeRule(tenantId);
    const points = rule ? (rule.parameters as WelcomeBonusParams).points : 0;
    if (!rule || !Number.isInteger(points) || points <= 0) {
      return { granted: 0, entryId: null };
    }

    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(accounts)
        .where(
          and(eq(accounts.memberId, memberId), eq(accounts.tenantId, tenantId)),
        )
        .limit(1);
      if (!row) throw new NotFoundException('Account not found');
      const account = await this.lockAccount(tx, row.id, tenantId);
      const entry = await this.insertEntry(tx, {
        tenantId,
        accountId: account.id,
        entryType: 'accrual',
        points,
        balanceBefore: account.balancePoints,
        source: 'system',
        idempotencyKey,
        ruleSnapshot: {
          ruleId: rule.id,
          name: rule.name,
          version: rule.version,
          ruleType: 'welcome_bonus',
          parameters: rule.parameters,
        },
      });
      return { granted: points, entryId: entry.id };
    });
  }

  async createRedemption(
    input: RedemptionInput,
  ): Promise<RedemptionRequestRow> {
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
    if (violation === 'over_balance') {
      throw new ConflictException('Insufficient balance');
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
    return this.db.transaction((tx) =>
      this.completeRedemptionTx(tx, requestId),
    );
  }

  async completeRedemptionTx(
    tx: Db,
    requestId: string,
  ): Promise<RedemptionRequestRow> {
    const request = await this.lockRequest(tx, requestId);

    if (request.status !== 'pending_verification') {
      throw new ConflictException(`Request is ${request.status}, not pending`);
    }
    if (request.expiresAt.getTime() <= Date.now()) {
      await tx
        .update(redemptionRequests)
        .set({ status: 'expired', updatedAt: new Date() })
        .where(eq(redemptionRequests.id, requestId));
      throw new ConflictException('Request expired');
    }

    const account = await this.lockAccount(
      tx,
      request.accountId,
      request.tenantId,
    );
    const caps = await this.activeRedemptionCap(tx, request.tenantId);
    const violation = checkRedemptionLimits({
      pointsRequested: request.pointsRequested,
      purchaseAmountMinor: request.purchaseAmountMinor,
      balance: account.balancePoints,
      params: caps?.parameters as RedemptionCapParams | undefined,
      minPriceCap: request.minPriceCapPoints,
    });
    if (violation === 'over_balance') {
      throw new ConflictException('Insufficient balance');
    }
    if (violation) {
      throw new UnprocessableEntityException(
        `Redemption limit violated: ${violation}`,
      );
    }

    await this.insertEntry(tx, {
      tenantId: request.tenantId,
      accountId: account.id,
      entryType: 'redemption',
      points: -request.pointsRequested,
      balanceBefore: account.balancePoints,
      storeId: request.storeId,
      employeeId: request.employeeId,
      source: 'cashier_panel',
      redemptionRequestId: request.id,
    });

    const [updated] = await tx
      .update(redemptionRequests)
      .set({ status: 'confirmed', updatedAt: new Date() })
      .where(eq(redemptionRequests.id, requestId))
      .returning();
    return updated;
  }

  /**
   * Cancels a redemption request. A pending request simply closes — no
   * points ever moved. A CONFIRMED request whose sale was never completed
   * (no linked purchase) is cancelled with a compensating append-only
   * adjustment entry that returns the spent points (approved rule change:
   * the sale may fail after the buyer confirmed the code). Once the request
   * is linked to a purchase, cancellation is refused — the spent points of
   * a completed sale are returned by the purchase refund flow instead.
   *
   * Locking: the request row first (serializes against confirm/cancel —
   * same order as completeRedemptionTx), then the account (serializes the
   * balance chain and the lots, as every entry-writing path does). The
   * status transition and the compensation commit in one transaction, so a
   * retried or concurrent cancel sees status 'cancelled' and stops — the
   * compensation can never be written twice.
   */
  async cancelRedemption(
    requestId: string,
    reason: string | null,
    actor: { employeeId: string | null; source: 'cashier_panel' | 'admin_panel' },
  ): Promise<RedemptionRequestRow> {
    return this.db.transaction(async (tx) => {
      const request = await this.lockRequest(tx, requestId);

      if (request.status === 'pending_verification') {
        const [updated] = await tx
          .update(redemptionRequests)
          .set({
            status: 'cancelled',
            cancelReason: reason,
            updatedAt: new Date(),
          })
          .where(eq(redemptionRequests.id, requestId))
          .returning();
        return updated;
      }
      if (request.status !== 'confirmed') {
        throw new ConflictException(
          `Request is ${request.status}, cannot cancel`,
        );
      }
      if (request.purchaseId) {
        throw new ConflictException(
          'Списание уже связано с завершённой продажей — оформите возврат по чеку',
        );
      }

      const account = await this.lockAccount(
        tx,
        request.accountId,
        request.tenantId,
      );

      const [redemptionEntry] = await tx
        .select()
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.redemptionRequestId, request.id),
            eq(ledgerEntries.entryType, 'redemption'),
          ),
        )
        .limit(1);
      if (!redemptionEntry) {
        throw new ConflictException(
          'Проводка списания не найдена — отмена невозможна',
        );
      }

      // Belt and braces on top of the state machine: any points already
      // returned against this redemption entry (same convention as the
      // purchase refund flow) are deducted, so points can never come back
      // twice even after manual data repairs.
      const returned = await tx
        .select({
          total: sql<number>`coalesce(sum(${ledgerEntries.points}), 0)::int`,
        })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.relatedEntryId, redemptionEntry.id),
            eq(ledgerEntries.entryType, 'adjustment'),
          ),
        );
      const give = Math.abs(redemptionEntry.points) - (returned[0]?.total ?? 0);
      if (give > 0) {
        // Positive adjustment → a fresh expirable lot backs the returned
        // points (ADR 0007), keeping balance = Σ entries = Σ active lots.
        await this.insertEntry(tx, {
          tenantId: request.tenantId,
          accountId: account.id,
          entryType: 'adjustment',
          points: give,
          balanceBefore: account.balancePoints,
          storeId: request.storeId,
          employeeId: actor.employeeId,
          source: actor.source,
          redemptionRequestId: request.id,
          relatedEntryId: redemptionEntry.id,
          reason: `Отмена подтверждённого списания: ${reason ?? 'без причины'}`,
          ruleSnapshot: {
            kind: 'redemption_cancel',
            redemptionRequestId: request.id,
          },
        });
      }

      const [updated] = await tx
        .update(redemptionRequests)
        .set({
          status: 'cancelled',
          cancelReason: reason,
          updatedAt: new Date(),
        })
        .where(eq(redemptionRequests.id, requestId))
        .returning();
      return updated;
    });
  }

  /** Sweeper: expires overdue pending requests. Returns the affected count. */
  async expireDue(): Promise<number> {
    const rows = await this.db
      .update(redemptionRequests)
      .set({ status: 'expired', updatedAt: new Date() })
      .where(
        and(
          eq(redemptionRequests.status, 'pending_verification'),
          lte(redemptionRequests.expiresAt, new Date()),
        ),
      )
      .returning({ id: redemptionRequests.id });
    return rows.length;
  }

  /**
   * Auto-cancel confirmed redemptions whose receipt never came: points are
   * burned at confirm, and a confirmed request with no purchaseId after the
   * 24 h binding window would otherwise keep them burned forever. Uses the
   * same compensating-cancel path as the cashier panel (idempotent — the
   * status transition serializes against a late receipt binding).
   */
  async cancelStaleConfirmedRedemptions(): Promise<number> {
    const stale = await this.db
      .select({ id: redemptionRequests.id })
      .from(redemptionRequests)
      .where(
        and(
          eq(redemptionRequests.status, 'confirmed'),
          isNull(redemptionRequests.purchaseId),
          sql`${redemptionRequests.updatedAt} < now() - make_interval(hours => 24)`,
        ),
      )
      .limit(100);
    let cancelled = 0;
    for (const row of stale) {
      try {
        await this.cancelRedemption(
          row.id,
          'Автоотмена: чек не пробит в течение 24 часов, баллы возвращены',
          { employeeId: null, source: 'admin_panel' },
        );
        cancelled += 1;
      } catch (error) {
        // A receipt bound between the select and the cancel — the request
        // is legitimately sold; skip and move on.
        this.logger.warn(
          `stale redemption ${row.id} skipped: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      }
    }
    return cancelled;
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
          eq(pointLots.status, 'active'),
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
        const lots = await this.selectActiveLotsForUpdate(tx, accountId).then(
          (rows) => rows.filter((lot) => lot.expiresAt.getTime() <= Date.now()),
        );
        if (lots.length === 0) return 0;

        const toBurn = lots.reduce((sum, lot) => sum + lot.remainingPoints, 0);
        const periods = [
          ...new Set(lots.map((lot) => lot.earnedPeriod)),
        ].sort();
        const entry = await this.insertEntry(tx, {
          tenantId: account.tenantId,
          accountId: account.id,
          entryType: 'expire',
          points: -toBurn,
          balanceBefore: account.balancePoints,
          source: 'system',
          reason: `Истёк срок годности баллов (партии ${periods.join(', ')})`,
        });
        for (const lot of lots) {
          await tx
            .update(pointLots)
            .set({
              remainingPoints: 0,
              status: 'expired',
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
    if (!row) throw new NotFoundException('Redemption request not found');
    return row;
  }

  async findEntry(entryId: string): Promise<LedgerEntryRow> {
    const [row] = await this.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.id, entryId))
      .limit(1);
    if (!row) throw new NotFoundException('Ledger entry not found');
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
        .for('update');
      if (!entry) throw new NotFoundException('Entry not found');
      if (entry.entryType !== 'accrual') {
        throw new UnprocessableEntityException(
          'Only accrual entries can be refunded',
        );
      }

      const [alreadyRefunded] = await tx
        .select({ id: ledgerEntries.id })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.relatedEntryId, entryId),
            eq(ledgerEntries.entryType, 'refund'),
          ),
        )
        .limit(1);
      if (alreadyRefunded) {
        throw new ConflictException('Entry already refunded');
      }

      const account = await this.lockAccount(
        tx,
        entry.accountId,
        entry.tenantId,
      );
      if (account.balancePoints < entry.points) {
        throw new ConflictException('Insufficient balance for refund');
      }

      const refund = await this.insertEntry(tx, {
        tenantId: entry.tenantId,
        accountId: account.id,
        entryType: 'refund',
        points: -entry.points,
        balanceBefore: account.balancePoints,
        storeId: entry.storeId,
        employeeId: input.employeeId,
        source: 'admin_panel',
        relatedEntryId: entry.id,
        reason: input.reason,
      });
      return toEntryDto(refund);
    });
  }

  /**
   * Refunds a purchase the way the Teyca cashier station does: by amount or
   * by basket lines. Reverses the accrued points proportionally (capped at
   * what is still refundable) and gives back the points the buyer spent in
   * that sale, when the sale's redemption is linked to the purchase.
   * Everything is compensating entries — nothing is ever deleted (ADR 0005).
   */
  async refundPurchase(
    purchaseId: string,
    input: RefundPurchaseInput,
  ): Promise<RefundPurchaseResult> {
    if (input.lines?.length && input.amountMinor) {
      throw new UnprocessableEntityException(
        'Укажите либо сумму возврата, либо позиции — не оба сразу',
      );
    }
    if (!input.lines?.length && !input.amountMinor) {
      throw new UnprocessableEntityException(
        'Нужна сумма возврата или позиции чека',
      );
    }

    return this.db.transaction(async (tx) => {
      const [purchase] = await tx
        .select()
        .from(purchases)
        .where(eq(purchases.id, purchaseId))
        .limit(1)
        .for('update');
      if (!purchase) throw new NotFoundException('Purchase not found');

      const [account] = await tx
        .select()
        .from(accounts)
        .where(
          and(
            eq(accounts.memberId, purchase.memberId),
            eq(accounts.tenantId, purchase.tenantId),
          ),
        )
        .limit(1);
      if (!account) throw new NotFoundException('Account not found');
      const locked = await this.lockAccount(tx, account.id, purchase.tenantId);
      let balance = locked.balancePoints;

      const prior = await tx
        .select()
        .from(purchaseRefunds)
        .where(eq(purchaseRefunds.purchaseId, purchaseId));
      const refundedAmount = prior.reduce(
        (sum, row) => sum + Number(row.amountMinor),
        0,
      );
      const refundedPoints = prior.reduce(
        (sum, row) => sum + row.pointsReversed,
        0,
      );
      const returnedQty = new Map<string, number>();
      for (const row of prior) {
        for (const line of (row.lines ?? []) as {
          productId: string;
          qty: number;
        }[]) {
          returnedQty.set(
            line.productId,
            (returnedQty.get(line.productId) ?? 0) + line.qty,
          );
        }
      }

      const [accrual] = await tx
        .select()
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.purchaseId, purchaseId),
            eq(ledgerEntries.entryType, 'accrual'),
          ),
        )
        .limit(1);

      // The refund amount: computed from basket lines, or taken as is.
      let refundAmount: number;
      let linesOut: { productId: string; qty: number }[] | null = null;
      if (input.lines?.length) {
        const basket = (purchase.basket ?? null) as StoredBasketLine[] | null;
        if (!basket?.length) {
          throw new UnprocessableEntityException(
            'Покупка записана без товарных позиций — доступен возврат только на сумму',
          );
        }
        refundAmount = 0;
        linesOut = [];
        for (const line of input.lines) {
          const basketLine = basket.find(
            (row) => row.productId === line.productId,
          );
          if (!basketLine) {
            throw new UnprocessableEntityException(
              'Товар не найден в чеке этой покупки',
            );
          }
          const remaining =
            basketLine.qty - (returnedQty.get(line.productId) ?? 0);
          if (line.qty > remaining) {
            throw new ConflictException(
              remaining > 0
                ? `По товару можно вернуть ещё не более ${remaining} шт.`
                : 'По этому товару всё уже возвращено',
            );
          }
          refundAmount += line.qty * basketLine.unitPriceMinor;
          linesOut.push({ productId: line.productId, qty: line.qty });
        }
      } else {
        refundAmount = input.amountMinor as number;
      }

      const purchaseAmount = Number(purchase.amountMinor);
      const amountLeft = purchaseAmount - refundedAmount;
      if (refundAmount > amountLeft) {
        throw new ConflictException(
          amountLeft > 0
            ? `По чеку можно вернуть ещё не более ${amountLeft} коп.`
            : 'Чек уже полностью возвращён',
        );
      }

      const written: LedgerEntryRow[] = [];

      // 1) Give back the points spent in this sale (linked redemptions)
      // first, as fresh lot-backed points — the balance=Σlots invariant must
      // hold. Coming first also funds the accrual reversal of a full refund:
      // the buyer may have spent everything the sale brought them.
      let pointsReturned = 0;
      const requests = await tx
        .select({ id: redemptionRequests.id })
        .from(redemptionRequests)
        .where(
          and(
            eq(redemptionRequests.purchaseId, purchaseId),
            eq(redemptionRequests.status, 'confirmed'),
          ),
        );
      if (requests.length > 0) {
        const redemptionEntries = await tx
          .select()
          .from(ledgerEntries)
          .where(
            and(
              eq(ledgerEntries.entryType, 'redemption'),
              inArray(
                ledgerEntries.redemptionRequestId,
                requests.map((row) => row.id),
              ),
            ),
          );
        for (const redemption of redemptionEntries) {
          const spent = Math.abs(redemption.points);
          const returnedRows = await tx
            .select({
              total: sql<number>`coalesce(sum(${ledgerEntries.points}), 0)::int`,
            })
            .from(ledgerEntries)
            .where(
              and(
                eq(ledgerEntries.relatedEntryId, redemption.id),
                eq(ledgerEntries.entryType, 'adjustment'),
              ),
            );
          const alreadyReturned = returnedRows[0]?.total ?? 0;
          const remainingReturn = spent - alreadyReturned;
          if (remainingReturn <= 0) continue;
          const give = Math.min(
            remainingReturn,
            Math.round((spent * refundAmount) / purchaseAmount),
          );
          if (give <= 0) continue;
          written.push(
            await this.insertEntry(tx, {
              tenantId: purchase.tenantId,
              accountId: account.id,
              entryType: 'adjustment',
              points: give,
              balanceBefore: balance,
              storeId: purchase.storeId,
              employeeId: input.employeeId,
              source: input.source,
              purchaseId: purchase.id,
              relatedEntryId: redemption.id,
              reason: `Возврат списанных баллов по чеку: ${input.reason}`,
              ruleSnapshot: {
                purchaseId: purchase.id,
                refundAmountMinor: refundAmount,
                kind: 'redemption_return',
              },
            }),
          );
          balance += give;
          pointsReturned += give;
        }
      }

      // 2) Reverse the accrued points, proportionally to the returned money.
      let pointsReversed = 0;
      if (accrual) {
        const remainingPoints = accrual.points - refundedPoints;
        if (remainingPoints > 0) {
          pointsReversed = Math.min(
            remainingPoints,
            Math.round((accrual.points * refundAmount) / purchaseAmount),
          );
          if (pointsReversed > 0) {
            if (balance < pointsReversed) {
              throw new ConflictException(
                'На счёте недостаточно баллов для отмены начисления — часть уже списана или сгорела',
              );
            }
            written.push(
              await this.insertEntry(tx, {
                tenantId: purchase.tenantId,
                accountId: account.id,
                entryType: 'refund',
                points: -pointsReversed,
                balanceBefore: balance,
                storeId: purchase.storeId,
                employeeId: input.employeeId,
                source: input.source,
                purchaseId: purchase.id,
                relatedEntryId: accrual.id,
                reason: input.reason,
                ruleSnapshot: {
                  purchaseId: purchase.id,
                  refundAmountMinor: refundAmount,
                },
              }),
            );
            balance -= pointsReversed;
          }
        }
      }

      const [refundRow] = await tx
        .insert(purchaseRefunds)
        .values({
          tenantId: purchase.tenantId,
          purchaseId: purchase.id,
          employeeId: input.employeeId,
          amountMinor: refundAmount,
          pointsReversed,
          pointsReturned,
          lines: linesOut as Record<string, unknown>[] | null,
          reason: input.reason,
        })
        .returning();

      return {
        refund: {
          id: refundRow.id,
          amountMinor: Number(refundRow.amountMinor),
          pointsReversed,
          pointsReturned,
          lines: linesOut,
          createdAt: refundRow.createdAt,
        },
        entries: written.map(toEntryDto),
      };
    });
  }

  /** The member's purchases with refund state — the РМК «Возврат» picker. */
  async purchasesForAccount(
    memberId: string,
    page: number,
    limit: number,
    storeIds?: string[],
  ): Promise<{
    items: PurchaseDto[];
    total: number;
    page: number;
    limit: number;
  }> {
    if (storeIds?.length === 0) return { items: [], total: 0, page, limit };
    const scope = and(
      eq(purchases.memberId, memberId),
      ...(storeIds ? [inArray(purchases.storeId, storeIds)] : []),
    );
    const [rows, counted] = await Promise.all([
      this.db
        .select({
          purchase: purchases,
          storeName: stores.name,
          storeCity: stores.city,
        })
        .from(purchases)
        .innerJoin(stores, eq(stores.id, purchases.storeId))
        .where(scope)
        .orderBy(desc(purchases.purchasedAt))
        .limit(limit)
        .offset((page - 1) * limit),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(purchases)
        .where(scope),
    ]);

    const ids = rows.map((row) => row.purchase.id);
    const total = counted[0]?.count ?? 0;
    if (ids.length === 0) return { items: [], total, page, limit };

    const [accruals, refundRows, requestRows] = await Promise.all([
      this.db
        .select({
          purchaseId: ledgerEntries.purchaseId,
          points: ledgerEntries.points,
        })
        .from(ledgerEntries)
        .where(
          and(
            inArray(ledgerEntries.purchaseId, ids),
            eq(ledgerEntries.entryType, 'accrual'),
          ),
        ),
      this.db
        .select()
        .from(purchaseRefunds)
        .where(inArray(purchaseRefunds.purchaseId, ids)),
      this.db
        .select({
          purchaseId: redemptionRequests.purchaseId,
          points: redemptionRequests.pointsRequested,
        })
        .from(redemptionRequests)
        .where(
          and(
            inArray(redemptionRequests.purchaseId, ids),
            eq(redemptionRequests.status, 'confirmed'),
          ),
        ),
    ]);

    const items = rows.map(({ purchase, storeName, storeCity }) => {
      const accrued = accruals
        .filter((row) => row.purchaseId === purchase.id)
        .reduce((sum, row) => sum + row.points, 0);
      const purchaseRefundRows = refundRows.filter(
        (row) => row.purchaseId === purchase.id,
      );
      const refundedAmount = purchaseRefundRows.reduce(
        (sum, row) => sum + Number(row.amountMinor),
        0,
      );
      const refundedPoints = purchaseRefundRows.reduce(
        (sum, row) => sum + row.pointsReversed,
        0,
      );
      const returnedPoints = purchaseRefundRows.reduce(
        (sum, row) => sum + row.pointsReturned,
        0,
      );
      const returnedQty: Record<string, number> = {};
      for (const refund of purchaseRefundRows) {
        for (const line of (refund.lines ?? []) as {
          productId: string;
          qty: number;
        }[]) {
          returnedQty[line.productId] =
            (returnedQty[line.productId] ?? 0) + line.qty;
        }
      }
      const spentPoints = requestRows
        .filter((row) => row.purchaseId === purchase.id)
        .reduce((sum, row) => sum + row.points, 0);
      return {
        id: purchase.id,
        purchasedAt: purchase.purchasedAt,
        storeId: purchase.storeId,
        storeName,
        storeCity,
        externalRef: purchase.externalRef,
        amountMinor: Number(purchase.amountMinor),
        accruedPoints: accrued,
        spentPoints,
        refundedAmountMinor: refundedAmount,
        refundedPoints,
        returnedPoints,
        refundablePoints: accrued - refundedPoints,
        refundableAmountMinor: Number(purchase.amountMinor) - refundedAmount,
        basket: (purchase.basket ?? null) as StoredBasketLine[] | null,
        returnedQty,
      } satisfies PurchaseDto;
    });
    return { items, total, page, limit };
  }

  async findPurchase(
    purchaseId: string,
  ): Promise<typeof purchases.$inferSelect> {
    const [row] = await this.db
      .select()
      .from(purchases)
      .where(eq(purchases.id, purchaseId))
      .limit(1);
    if (!row) throw new NotFoundException('Purchase not found');
    return row;
  }

  /**
   * Manual balance correction. With an idempotency key the call is safe to
   * retry or run concurrently: the replay check sits INSIDE the account
   * lock (same pattern as accrue), and the partial unique index on
   * ledger_entries.idempotency_key is the last line of defence for races
   * that never serialize on this account. A replay only honours an entry
   * that IS this correction (type/tenant/account/points/reason) — a key
   * reused with a different payload is a 409, never a silent replay.
   */
  async adjust(
    input: AdjustInput,
  ): Promise<{ entry: LedgerEntryDto; replay: boolean }> {
    if (!Number.isInteger(input.points) || input.points === 0) {
      throw new UnprocessableEntityException(
        'points must be a non-zero integer',
      );
    }
    try {
      return await this.db.transaction(async (tx) => {
        const account = await this.lockAccount(
          tx,
          input.accountId,
          input.tenantId,
        );
        if (input.idempotencyKey) {
          const existing = await this.entryByIdempotencyKey(
            input.idempotencyKey,
            tx,
          );
          if (existing) {
            assertAdjustmentReplay(existing, input);
            return { entry: toEntryDto(existing), replay: true };
          }
        }
        if (account.balancePoints + input.points < 0) {
          throw new ConflictException(
            'Adjustment would make the balance negative',
          );
        }
        const entry = await this.insertEntry(tx, {
          tenantId: input.tenantId,
          accountId: account.id,
          entryType: 'adjustment',
          points: input.points,
          balanceBefore: account.balancePoints,
          employeeId: input.employeeId,
          source: 'admin_panel',
          reason: input.reason,
          idempotencyKey: input.idempotencyKey ?? null,
          lotExpiresAt: input.expiresAt ?? null,
        });
        return { entry: toEntryDto(entry), replay: false };
      });
    } catch (error) {
      if (
        input.idempotencyKey &&
        uniqueViolationConstraint(error) === 'ledger_entries_idempotency_key'
      ) {
        const existing = await this.entryByIdempotencyKey(input.idempotencyKey);
        if (existing) {
          assertAdjustmentReplay(existing, input);
          return { entry: toEntryDto(existing), replay: true };
        }
        throw new ConflictException(
          'Idempotency key was already used with a different payload',
        );
      }
      throw error;
    }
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
          eq(ledgerEntries.entryType, 'import_opening'),
        ),
      )
      .limit(1);
    if (existing) return { entryId: existing.id, alreadyExisted: true };

    const [account] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, input.accountId))
      .limit(1)
      .for('update');
    if (!account) throw new NotFoundException('Account not found');

    const entry = await this.insertEntry(tx, {
      tenantId: input.tenantId,
      accountId: account.id,
      entryType: 'import_opening',
      points: input.points,
      balanceBefore: account.balancePoints,
      source: 'import',
      reason: input.sourceFile
        ? `Миграция: ${input.sourceFile}`
        : 'Миграция баланса',
      idempotencyKey: input.idempotencyKey,
    });
    return { entryId: entry.id, alreadyExisted: false };
  }

  /**
   * Signed balance correction from an external mirror sync (ADR 0013): brings
   * the Loya balance in line with the system of record (e.g. Teyca) for as
   * long as that system runs the program. Idempotent per key — the syncer
   * replays windows freely, the anchor absorbs duplicates.
   */
  async syncAdjustment(input: {
    tenantId: string;
    accountId: string;
    points: number;
    reason: string;
    idempotencyKey: string;
  }): Promise<{ replayed: boolean; points: number }> {
    if (!Number.isInteger(input.points) || input.points === 0) {
      throw new UnprocessableEntityException(
        'points must be a non-zero integer',
      );
    }
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: ledgerEntries.id, points: ledgerEntries.points })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing) return { replayed: true, points: existing.points };

      const account = await this.lockAccount(
        tx,
        input.accountId,
        input.tenantId,
      );
      if (account.balancePoints + input.points < 0) {
        throw new ConflictException('Коррекция уведёт баланс в минус');
      }
      const entry = await this.insertEntry(tx, {
        tenantId: input.tenantId,
        accountId: account.id,
        entryType: 'adjustment',
        points: input.points,
        balanceBefore: account.balancePoints,
        employeeId: null,
        source: 'system',
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
      });
      return { replayed: false, points: entry.points };
    });
  }

  /* ---------------------------------------------------------------- */
  /* Reads                                                             */
  /* ---------------------------------------------------------------- */

  /** Client-card dashboard: spend, checks, ops, last purchase (Teyca parity). */
  async accountSummary(
    memberId: string,
    accountId: string,
  ): Promise<{
    purchasesCount: number;
    totalSpendMinor: number;
    avgCheckMinor: number | null;
    lastPurchaseAt: Date | null;
    entriesCount: number;
  }> {
    const [purchaseStats, entryStats] = await Promise.all([
      this.db
        .select({
          count: sql<number>`count(*)::int`,
          total: sql<string>`coalesce(sum(${purchases.amountMinor}), 0)::bigint`,
          last: sql<Date | null>`max(${purchases.purchasedAt})`,
        })
        .from(purchases)
        .where(eq(purchases.memberId, memberId)),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.accountId, accountId)),
    ]);
    const purchasesCount = purchaseStats[0]?.count ?? 0;
    const totalSpendMinor = Number(purchaseStats[0]?.total ?? 0);
    return {
      purchasesCount,
      totalSpendMinor,
      avgCheckMinor:
        purchasesCount > 0
          ? Math.round(totalSpendMinor / purchasesCount)
          : null,
      lastPurchaseAt: purchaseStats[0]?.last ?? null,
      entriesCount: entryStats[0]?.count ?? 0,
    };
  }

  async entriesForAccount(
    accountId: string,
    page: number,
    limit: number,
  ): Promise<{
    items: LedgerEntryDto[];
    total: number;
    page: number;
    limit: number;
  }> {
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
    mismatches: {
      accountId: string;
      balancePoints: number;
      ledgerSum: number;
    }[];
    lotsMismatchCount: number;
    lotsMismatches: {
      accountId: string;
      balancePoints: number;
      lotsSum: number;
    }[];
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
    `)) as unknown as {
      rows: {
        account_id: string;
        balance_points: number;
        ledger_sum: number;
      }[];
    };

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
    `)) as unknown as {
      rows: { account_id: string; balance_points: number; lots_sum: number }[];
    };

    const all =
      rows.rows ??
      (rows as unknown as {
        account_id: string;
        balance_points: number;
        ledger_sum: number;
      }[]);
    const mismatches = all
      .filter((r) => r.balance_points !== r.ledger_sum)
      .map((r) => ({
        accountId: r.account_id,
        balancePoints: r.balance_points,
        ledgerSum: r.ledger_sum,
      }));
    const allLots =
      lotRows.rows ??
      (lotRows as unknown as {
        account_id: string;
        balance_points: number;
        lots_sum: number;
      }[]);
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
    return tx.transaction(async (inner) => {
      const [row] = await inner
        .select({ account: accounts, member: members })
        .from(accounts)
        .innerJoin(members, eq(members.id, accounts.memberId))
        .where(
          and(
            eq(accounts.id, accountId),
            eq(accounts.tenantId, tenantId),
            eq(members.tenantId, tenantId),
          ),
        )
        .limit(1)
        .for('update', { of: accounts });
      if (!row) throw new NotFoundException('Account not found');
      if (row.account.status !== 'active' || row.member.status !== 'active') {
        throw new ConflictException('Member account is blocked');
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
    if (!row) throw new NotFoundException('Store not found in this network');
    if (row.status !== 'active') {
      throw new ConflictException('Store is closed');
    }
    return row;
  }

  /**
   * Back-fills redemption_requests.purchase_id when the cashier station
   * completes a sale that spent bonuses: the refund flow uses the link to
   * give the spent points back (Teyca parity).
   */
  private async linkRedemptionToPurchase(
    tx: Db,
    tenantId: string,
    accountId: string,
    storeId: string,
    requestId: string,
    purchaseId: string,
  ): Promise<void> {
    const [request] = await tx
      .select()
      .from(redemptionRequests)
      .where(eq(redemptionRequests.id, requestId))
      .limit(1)
      .for('update');
    if (!request) throw new NotFoundException('Redemption request not found');
    if (request.tenantId !== tenantId) {
      throw new UnprocessableEntityException(
        'Redemption request belongs to another network',
      );
    }
    if (request.accountId !== accountId) {
      throw new UnprocessableEntityException(
        'Redemption request belongs to another member',
      );
    }
    if (request.storeId !== storeId) {
      throw new UnprocessableEntityException(
        'Redemption request belongs to another store',
      );
    }
    if (request.status !== 'confirmed') {
      throw new ConflictException(
        `Списание ещё не подтверждено (статус: ${request.status}) — сначала введите код`,
      );
    }
    if (request.purchaseId && request.purchaseId !== purchaseId) {
      throw new ConflictException('Списание уже привязано к другой покупке');
    }
    if (request.purchaseId === purchaseId) return;
    await tx
      .update(redemptionRequests)
      .set({ purchaseId, updatedAt: new Date() })
      .where(eq(redemptionRequests.id, requestId));
  }

  /** Flat or tiered accrual rule — either type may serve as the base rule. */
  private async activeAccrualRule(tx: Db, tenantId: string) {
    const [row] = await tx
      .select()
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          inArray(loyaltyRules.ruleType, [
            'accrual_percent',
            'tiered_cashback',
          ]),
          eq(loyaltyRules.status, 'active'),
          this.ruleWindow(),
        ),
      )
      .orderBy(loyaltyRules.priority)
      .limit(1);
    return row ?? null;
  }

  /**
   * Admin-set fixed cashback override for the member, or null when the
   * percent should come from the tiered rule (DB CHECK bounds it 0..30).
   */
  private async fixedCashbackPercent(
    tx: Db,
    memberId: string,
  ): Promise<number | null> {
    const [row] = await tx
      .select({ percent: members.fixedCashbackPercent })
      .from(members)
      .where(eq(members.id, memberId))
      .limit(1);
    return row?.percent ?? null;
  }

  /**
   * Money-paid spend of the running month without any writes — the preview's
   * stand-in for `bumpPeriodSpend` (the tiered percent includes the current
   * purchase, ADR 0006).
   */
  private async peekPeriodSpend(tx: Db, memberId: string): Promise<number> {
    const period = periodOf(new Date());
    const [row] = await tx
      .select({ spendMinor: memberPeriodStats.spendMinor })
      .from(memberPeriodStats)
      .where(
        and(
          eq(memberPeriodStats.memberId, memberId),
          eq(memberPeriodStats.period, period),
        ),
      )
      .limit(1);
    return row ? Number(row.spendMinor) : 0;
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
   * Active promotions with an accrual_percent rule for the store
   * (promotions without store restrictions apply everywhere), ordered by
   * priority asc with createdAt as a deterministic tie-break, filtered to
   * the stackable subset per their combination modes (ADR 0011).
   */
  private async applicableAccrualPromotions(
    tx: Db,
    tenantId: string,
    storeId: string,
    at = new Date(),
    rejected?: RejectedPromotionRule[],
    args: { memberId?: string | null; items?: ReceiptItem[] | null } = {},
  ) {
    const candidateRows = await tx
      .select({
        id: promotions.id,
        title: promotions.title,
        version: promotions.version,
        combinationMode: promotions.combinationMode,
        ruleType: promotionRules.ruleType,
        ruleParameters: promotionRules.parameters,
        conditions: promotions.conditions,
        limits: promotions.limits,
        timezone: promotions.timezone,
      })
      .from(promotions)
      .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          eq(promotions.status, 'active'),
          inArray(promotionRules.ruleType, [
            'accrual_percent',
            'accrual_fixed',
          ]),
          or(isNull(promotions.startsAt), lte(promotions.startsAt, at)),
          or(isNull(promotions.endsAt), gte(promotions.endsAt, at)),
          sql`(
            not exists (select 1 from promotion_stores ps where ps.promotion_id = ${promotions.id})
            or exists (
              select 1 from promotion_stores ps2
              where ps2.promotion_id = ${promotions.id} and ps2.store_id = ${storeId}
            )
          )`,
        ),
      )
      .orderBy(promotions.priority, promotions.createdAt);

    // A promotion may carry several rules; keep only its first valid accrual
    // row (percent or fixed, ADR 0023). Invalid parameters/config are audited
    // rejections; unmet receipt conditions silently exclude the promotion.
    const rows: (typeof candidateRows)[number][] = [];
    const seen = new Set<string>();
    const conditionsById = new Map<string, ReturnType<typeof parseConditions>>();
    for (const row of candidateRows) {
      const params = row.ruleParameters as Record<string, unknown> | null;
      const validPercent =
        row.ruleType === 'accrual_percent' &&
        params !== null &&
        isValidAccrualParams(params as unknown as AccrualParams);
      const validFixed =
        row.ruleType === 'accrual_fixed' &&
        params !== null &&
        isValidAccrualFixedParams(params as unknown as AccrualFixedParams);
      if (!validPercent && !validFixed) {
        rejected?.push({
          id: row.id,
          title: row.title,
          version: row.version,
          ruleParameters: row.ruleParameters,
        });
        continue;
      }
      if (seen.has(row.id)) continue;
      const conditions = parseConditions(row.conditions);
      if (conditions === null) {
        rejected?.push({
          id: row.id,
          title: row.title,
          version: row.version,
          ruleParameters: row.ruleParameters,
        });
        continue;
      }
      conditionsById.set(row.id, conditions);
      seen.add(row.id);
      rows.push(row);
    }

    // Receipt-level conditions (ADR 0023). Birthday promotions need the
    // member's birthDate — one select by the PK (ADR 0026-followup).
    const [memberBirthDate] = args.memberId
      ? await tx
          .select({ birthDate: members.birthDate })
          .from(members)
          .where(eq(members.id, args.memberId))
          .limit(1)
      : [];
    const applicableRows = rows.filter((row) =>
      matchesReceiptConditions(conditionsById.get(row.id)!, {
        at,
        timezone: row.timezone,
        items: args.items ?? null,
        memberBirthDate: memberBirthDate?.birthDate ?? null,
      }),
    );
    if (applicableRows.length === 0) return [];

    // Per-member limits (ADR 0023), counted over promotion_applications.
    const limitedRows = [];
    if (args.memberId) {
      const limitedIds = applicableRows
        .filter((row) => parsePerMemberLimit(row.limits) !== null)
        .map((row) => row.id);
      const applicationRows = limitedIds.length
        ? await tx
            .select({
              promotionId: promotionApplications.promotionId,
              appliedAt: promotionApplications.appliedAt,
            })
            .from(promotionApplications)
            .where(
              and(
                inArray(promotionApplications.promotionId, limitedIds),
                eq(promotionApplications.memberId, args.memberId),
              ),
            )
        : [];
      for (const row of applicableRows) {
        const limit = parsePerMemberLimit(row.limits);
        if (limit === null) {
          limitedRows.push(row);
          continue;
        }
        const windowStart = zonedWindowStart(at, row.timezone, limit.period);
        const used = applicationRows.filter(
          (application) =>
            application.promotionId === row.id &&
            (windowStart === null ||
              new Date(application.appliedAt).getTime() >=
                windowStart.getTime()),
        ).length;
        if (used < limit.count) {
          limitedRows.push(row);
        } else {
          rejected?.push({
            id: row.id,
            title: row.title,
            version: row.version,
            ruleParameters: row.ruleParameters,
            reason: 'member_limit_reached',
          });
        }
      }
    } else {
      for (const row of applicableRows) {
        if (parsePerMemberLimit(row.limits) === null) limitedRows.push(row);
      }
    }
    if (limitedRows.length === 0) return [];

    const ids = limitedRows.map((row) => row.id);
    const partnerRows = await tx
      .select({
        promotionId: promotionCombinations.promotionId,
        allowedPromotionId: promotionCombinations.allowedPromotionId,
      })
      .from(promotionCombinations)
      .where(inArray(promotionCombinations.promotionId, ids));

    const partners = new Map<string, Set<string>>();
    for (const row of partnerRows) {
      let set = partners.get(row.promotionId);
      if (!set) {
        set = new Set();
        partners.set(row.promotionId, set);
      }
      set.add(row.allowedPromotionId);
    }

    return selectStackablePromotions(
      limitedRows.map((row) => ({
        ...row,
        combinationMode:
          row.combinationMode as StackCandidate['combinationMode'],
      })),
      (id) => partners.get(id) ?? new Set<string>(),
    );
  }

  private async recordRejectedPromotionRules(
    tx: Db,
    tenantId: string,
    rejected: RejectedPromotionRule[],
  ): Promise<void> {
    for (const promotion of rejected) {
      const reason = promotion.reason ?? 'invalid_rule_parameters';
      await tx
        .insert(auditLogs)
        .values({
          tenantId,
          actorType: 'system',
          actorId: null,
          action: 'promotion.rule_rejected',
          entityType: 'promotion',
          entityId: promotion.id,
          eventKey: `promotion.rule_rejected:${promotion.id}:${promotion.version}:${reason}`,
          details: {
            promotionVersion: promotion.version,
            reason,
            parameters: promotion.ruleParameters,
          } as Record<string, unknown>,
        })
        .onConflictDoNothing({
          target: auditLogs.eventKey,
          where: sql`${auditLogs.eventKey} is not null`,
        });
    }
  }

  private async activeRedemptionCap(tx: Db, tenantId: string) {
    const [row] = await tx
      .select()
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          eq(loyaltyRules.ruleType, 'redemption_cap'),
          eq(loyaltyRules.status, 'active'),
          this.ruleWindow(),
        ),
      )
      .orderBy(loyaltyRules.priority)
      .limit(1);
    return row ?? null;
  }

  private async activeWelcomeRule(tenantId: string) {
    const [row] = await this.db
      .select()
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          eq(loyaltyRules.ruleType, 'welcome_bonus'),
          eq(loyaltyRules.status, 'active'),
          or(
            isNull(loyaltyRules.validFrom),
            lte(loyaltyRules.validFrom, new Date()),
          ),
          or(
            isNull(loyaltyRules.validTo),
            gte(loyaltyRules.validTo, new Date()),
          ),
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
        .for('update');
      if (!row) throw new NotFoundException('Redemption request not found');
      return row;
    });
  }

  /** Writes the entry, moves the balance, records audit + outbox atomically. */
  private async insertEntry(
    tx: Db,
    values: {
      tenantId: string;
      accountId: string;
      entryType: LedgerEntryRow['entryType'];
      points: number;
      balanceBefore: number;
      storeId?: string | null;
      employeeId?: string | null;
      source: LedgerEntryRow['source'];
      purchaseId?: string | null;
      redemptionRequestId?: string | null;
      relatedEntryId?: string | null;
      reason?: string | null;
      idempotencyKey?: string | null;
      ruleSnapshot?: unknown;
      /** Earned period for the lot of a positive entry ('YYYY-MM'). */
      lotEarnedPeriod?: string | null;
      /** Lot lifetime override (ADR 0023); null/omitted = the global policy. */
      lotExpiresAt?: Date | null;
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
        ruleSnapshot: (values.ruleSnapshot ?? null) as Record<
          string,
          unknown
        > | null,
        idempotencyKey: values.idempotencyKey ?? null,
      })
      .returning();

    await tx
      .update(accounts)
      .set({ balancePoints: balanceAfter, updatedAt: new Date() })
      .where(eq(accounts.id, values.accountId));

    await tx.insert(auditLogs).values({
      tenantId: values.tenantId,
      actorType: values.employeeId ? 'employee' : 'system',
      actorId: values.employeeId ?? null,
      action: `ledger.${values.entryType}`,
      entityType: 'ledger_entry',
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
        tenantId: values.tenantId,
        accountId: values.accountId,
        entryId: entry.id,
        points: values.points,
        balanceAfter,
      } as Record<string, unknown>,
    });

    // Point lots (ADR 0007): the balance must always equal the sum of
    // remaining points across active lots, maintained in the same tx.
    if (values.points > 0 && POSITIVE_LOT_ENTRY_TYPES.has(values.entryType)) {
      await this.createLotForEntry(
        tx,
        entry,
        values.points,
        values.lotEarnedPeriod,
        values.lotExpiresAt ?? null,
      );
    } else if (values.points < 0 && values.entryType !== 'expire') {
      // 'expire' entries burn their lots inside expireDueLots itself.
      if (values.entryType === 'refund' && values.relatedEntryId) {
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
    expiresAtOverride?: Date | null,
  ): Promise<void> {
    const period = earnedPeriod ?? periodOf(entry.createdAt);
    await tx.insert(pointLots).values({
      tenantId: entry.tenantId,
      accountId: entry.accountId,
      sourceEntryId: entry.id,
      earnedPeriod: period,
      expiresAt:
        expiresAtOverride ??
        periodEndExclusive(period, POINT_LOT_LIFETIME_MONTHS),
      originalPoints: points,
      remainingPoints: points,
    });
  }

  /**
   * Spends points from the account's active lots, oldest expiry first
   * (FIFO). Throws when the lots cannot cover the spend — the invariant
   * "balance = Σ remaining" must never silently break.
   */
  private async consumeLotsFifo(
    tx: Db,
    accountId: string,
    points: number,
  ): Promise<void> {
    let left = points;
    const lots = await this.selectActiveLotsForUpdate(tx, accountId);
    const available = lots.reduce((sum, lot) => sum + lot.remainingPoints, 0);
    if (available < left) {
      throw new ConflictException(
        'Point lots are out of sync with the balance',
      );
    }
    for (const lot of lots) {
      if (left === 0) break;
      const take = Math.min(lot.remainingPoints, left);
      left -= take;
      await tx
        .update(pointLots)
        .set({
          remainingPoints: lot.remainingPoints - take,
          updatedAt: new Date(),
        })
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
      .for('update');
    if (lot && lot.status === 'active' && lot.remainingPoints > 0) {
      const take = Math.min(lot.remainingPoints, left);
      left -= take;
      await tx
        .update(pointLots)
        .set({
          remainingPoints: lot.remainingPoints - take,
          updatedAt: new Date(),
        })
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
          eq(pointLots.status, 'active'),
          gt(pointLots.remainingPoints, 0),
        ),
      )
      .orderBy(asc(pointLots.expiresAt), asc(pointLots.createdAt))
      .for('update');
  }

  private async entryByIdempotencyKey(
    key: string,
    tx?: Db,
  ): Promise<LedgerEntryRow | undefined> {
    const [row] = await (tx ?? this.db)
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

/**
 * An idempotency-key replay of an adjustment is only honest when the stored
 * entry IS the requested correction: same entry type, tenant, account,
 * points and reason. Anything else means the key was reused with a
 * different payload — a 409, never a silent replay (used by both the
 * pre-insert replay check and the unique-violation catch path).
 */
export function assertAdjustmentReplay(
  existing: LedgerEntryRow,
  input: AdjustInput,
): void {
  const mismatches: string[] = [];
  if (existing.entryType !== 'adjustment') mismatches.push('entryType');
  if (existing.tenantId !== input.tenantId) mismatches.push('tenantId');
  if (existing.accountId !== input.accountId) mismatches.push('accountId');
  if (existing.points !== input.points) mismatches.push('points');
  if ((existing.reason ?? null) !== (input.reason ?? null)) {
    mismatches.push('reason');
  }
  if (mismatches.length > 0) {
    throw new ConflictException(
      `Idempotency key was already used with a different payload (${mismatches.join(', ')})`,
    );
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
