import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { DB, type Db } from '../database/database.module.js';
import {
  auditLogs,
  moyskladProducts,
  redemptionRequests,
} from '../database/schema.js';
import { MoySkladClient, type MsSalePosition } from './moysklad.client.js';
import {
  discountPercentForTarget,
  effectivePriceMinor,
} from '../promotions/discount-engine.js';

export const MOYSKLAD_REDEMPTION_APPLY_EVENT = 'moysklad.redemption_apply';

/** 1 point = 1 ₽ = 100 kopecks (ADR 0005). */
const KOPECKS_PER_POINT = 100;

/**
 * How long after confirmation a redemption may still be bound to a MoySklad
 * receipt. Points are burned at OTP confirm, so the window only guards
 * against binding a stale redemption to an unrelated receipt days later.
 */
const REDEMPTION_SALE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Receipts older than this are never patched (2026-12-17 incident): the
 * MoySklad webhook/poller delivers documents with a lag, and a patch that
 * lands after the cashier has already charged the full amount silently
 * understates the MoySklad revenue. Fresh receipts only — anything older
 * must be handled through the register or a manual correction.
 */
const RETRO_WINDOW_MS = 30 * 60 * 1000;

/**
 * Same anti-storm guards as the promotion-discount service (ADR 0027):
 * webhook re-deliveries, the poller and outbox retries can converge on one
 * document; concurrent passes are dropped and an echo right after a
 * successful patch is absorbed by the cooldown.
 */
const APPLY_COOLDOWN_MS = 15_000;

/** One sale position with the data the allocator needs. */
export interface RedeemablePosition {
  positionId: string;
  assortmentId: string | null;
  /** MoySklad base unit price, kopecks (the `discount` percent scales it). */
  priceMinor: number;
  /** Price the member actually sees now (after promotion patches), kopecks. */
  currentMinor: number;
  /** MoySklad minimum price for the product, kopecks; null = not discountable. */
  minPriceMinor: number | null;
  /** Units on the position (the discount is per position, the sum per unit). */
  quantity: number;
}

/**
 * Distributes a ruble-side redemption discount across receipt positions.
 * Headroom-first: the positions with the largest gap between the current
 * price and the minimum price absorb the discount first, each clamped to its
 * minimum price. Returns null when the positions cannot absorb the whole
 * discount (below_min_price, ADR 0008) — never a partial discount.
 */
export function allocateRedemptionDiscount(
  positions: RedeemablePosition[],
  discountMinor: number,
): Map<string, number> | null {
  if (discountMinor <= 0) return null;
  const order = [...positions]
    .map((position) => ({
      ...position,
      headroomMinor:
        position.minPriceMinor === null
          ? 0
          : position.currentMinor - position.minPriceMinor,
    }))
    .filter((position) => position.headroomMinor > 0)
    .sort((a, b) => b.headroomMinor - a.headroomMinor);
  const result = new Map<string, number>();
  let remaining = discountMinor;
  for (const position of order) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, position.headroomMinor);
    result.set(position.positionId, position.currentMinor - take);
    remaining -= take;
  }
  return remaining === 0 ? result : null;
}

export interface RedemptionPatchResult {
  /** Redemption request bound to this document, when patched. */
  redemptionRequestId: string | null;
  patchedCount: number;
  discountMinor: number;
  updatedSumMinor: number | null;
  note: string;
}

/**
 * Applies a confirmed redemption's ruble discount to a MoySklad sale
 * document and returns the redemption request for purchase linking
 * (ADR 0027). Points are already burned at OTP confirm (ADR 0008); this
 * only moves the discount into the receipt the member is paying for.
 */
@Injectable()
export class MoyskladRedemptionService {
  private readonly logger = new Logger(MoyskladRedemptionService.name);
  /** Documents with an apply pass currently running (in-process). */
  private readonly inFlight = new Set<string>();
  /** Document → when the last apply pass with patches finished. */
  private readonly lastAppliedAt = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly audit: AuditService,
  ) {}

  /**
   * Candidate: exactly one confirmed, unlinked redemption of the account,
   * confirmed recently (window above), for this store. Zero or several —
   * nothing is patched automatically; the receipt accrues at full price and
   * reconciliation stays manual.
   */
  async applyForSaleDoc(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    docId: string,
    loyaStoreId: string,
    context: {
      accountId: string;
      memberId: string;
      saleAt?: Date;
    } = { accountId: '', memberId: '' },
  ): Promise<RedemptionPatchResult> {
    const docKey = `${tenant.id}:${entity}:${docId}`;
    if (this.inFlight.has(docKey)) {
      return {
        redemptionRequestId: null,
        patchedCount: 0,
        discountMinor: 0,
        updatedSumMinor: null,
        note: 'another apply pass is already running',
      };
    }
    const lastApplied = this.lastAppliedAt.get(docKey);
    if (
      lastApplied !== undefined &&
      Date.now() - lastApplied < APPLY_COOLDOWN_MS
    ) {
      return {
        redemptionRequestId: null,
        patchedCount: 0,
        discountMinor: 0,
        updatedSumMinor: null,
        note: 'redemption recently applied (echo absorbed)',
      };
    }
    this.inFlight.add(docKey);
    try {
      return await this.applyForSaleDocInner(
        tenant,
        entity,
        docId,
        loyaStoreId,
        context,
        docKey,
      );
    } finally {
      this.inFlight.delete(docKey);
    }
  }

  private async applyForSaleDocInner(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    docId: string,
    loyaStoreId: string,
    context: { accountId: string; memberId: string; saleAt?: Date },
    docKey: string,
  ): Promise<RedemptionPatchResult> {
    const skip = (note: string): RedemptionPatchResult => ({
      redemptionRequestId: null,
      patchedCount: 0,
      discountMinor: 0,
      updatedSumMinor: null,
      note,
    });
    if (process.env.MOYSKLAD_REDEMPTION_ENABLED === 'false') {
      return skip('redemption patch disabled');
    }
    if (
      context.saleAt !== undefined &&
      Date.now() - context.saleAt.getTime() > RETRO_WINDOW_MS
    ) {
      // 2026-12-17 incident: retroactive patches understate the MoySklad
      // revenue — the cashier has already charged the full amount.
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'redemption.discount_skipped',
        entityType: 'redemption_request',
        entityId: docId,
        eventKey: `redemption.discount_skipped:${entity}:${docId}:retro`,
        details: {
          reason: 'retroactive_window',
          entity,
          documentId: docId,
          storeId: loyaStoreId,
          memberId: context.memberId,
          saleAt: context.saleAt.toISOString(),
        },
      });
      return skip('receipt too old for retroactive patch');
    }

    const candidates = await this.db
      .select({
        id: redemptionRequests.id,
        pointsRequested: redemptionRequests.pointsRequested,
        minPriceCapPoints: redemptionRequests.minPriceCapPoints,
        updatedAt: redemptionRequests.updatedAt,
      })
      .from(redemptionRequests)
      .where(
        and(
          eq(redemptionRequests.tenantId, tenant.id),
          eq(redemptionRequests.storeId, loyaStoreId),
          eq(redemptionRequests.accountId, context.accountId),
          eq(redemptionRequests.status, 'confirmed'),
          isNull(redemptionRequests.purchaseId),
          sql`${redemptionRequests.updatedAt} > now() - interval '${sql.raw(
            String(REDEMPTION_SALE_WINDOW_MS / 60000),
          )} minutes'`,
        ),
      )
      .orderBy(desc(redemptionRequests.updatedAt));
    if (candidates.length === 0) return skip('no confirmed redemption pending a receipt');
    if (candidates.length > 1) {
      return skip(
        `ambiguous: ${candidates.length} confirmed redemptions pending a receipt`,
      );
    }
    const candidate = candidates[0];
    const discountMinor = candidate.pointsRequested * KOPECKS_PER_POINT;
    if (discountMinor <= 0) return skip('redemption has no points');

    // Replays (webhook + poller + outbox retries) must not patch twice: an
    // applied marker exists → skip patching, but still bind for the accrual.
    const appliedEventKey = `redemption.discount_applied:${entity}:${docId}:${candidate.id}`;
    const [applied] = await this.db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(eq(auditLogs.eventKey, appliedEventKey))
      .limit(1);
    if (applied) {
      return {
        redemptionRequestId: candidate.id,
        patchedCount: 0,
        discountMinor,
        updatedSumMinor: null,
        note: 'already applied (replay)',
      };
    }

    try {
      const doc = await this.moysklad.saleDocumentById(
        tenant.slug,
        entity,
        docId,
        'expand=positions',
      );
      if (!doc) throw new Error('sale document disappeared while applying redemption');
      const positions = doc.positions?.rows ?? [];
      if (positions.length === 0)
        throw new Error('sale document has no positions');
      const minPrices = await this.minPriceMap(tenant.id, positions);
      const redeemable: RedeemablePosition[] = positions.flatMap((position) => {
        const assortmentId = this.uuidFromHref(position.assortment?.meta?.href);
        const priceMinor = Math.round(Number(position.price ?? 0));
        const discountRaw = Number(position.discount ?? 0);
        const discountPercent = Number.isFinite(discountRaw)
          ? discountRaw
          : 0;
        // Effective price = base price after the position's own discount
        // percent (the discountedPrice field is silently dropped by the
        // MoySklad API, ADR 0027).
        const currentMinor = effectivePriceMinor(priceMinor, discountPercent);
        if (!assortmentId || !Number.isFinite(priceMinor)) return [];
        const minPriceMinor = minPrices.get(assortmentId) ?? null;
        if (minPriceMinor === null) return [];
        return [
          {
            positionId: position.id,
            assortmentId,
            priceMinor,
            currentMinor,
            minPriceMinor,
            quantity: Math.max(1, Math.round(Number(position.quantity ?? 1))),
          },
        ];
      });

      const allocation = allocateRedemptionDiscount(redeemable, discountMinor);
      if (!allocation) {
        await this.audit.recordAsync({
          actor: { system: true },
          tenantId: tenant.id,
          action: 'redemption.discount_skipped',
          entityType: 'redemption_request',
          entityId: candidate.id,
          eventKey: `redemption.discount_skipped:${entity}:${docId}:${candidate.id}`,
          details: {
            reason: 'below_min_price',
            entity,
            documentId: docId,
            storeId: loyaStoreId,
            memberId: context.memberId,
            pointsRequested: candidate.pointsRequested,
            discountMinor,
          },
        });
        return skip('discount exceeds the receipt minimum-price headroom');
      }

      for (const [positionId, targetMinor] of allocation) {
        const position = redeemable.find(
          (row) => row.positionId === positionId,
        );
        const percent =
          position !== undefined
            ? discountPercentForTarget(position.priceMinor, targetMinor)
            : null;
        if (percent === null) {
          throw new Error(
            `redemption discount: no discount percent for position ${positionId}`,
          );
        }
        await this.moysklad.patchSalePosition(
          tenant.slug,
          entity,
          docId,
          positionId,
          { discount: percent },
        );
      }

      const fresh = await this.moysklad.saleDocumentById(tenant.slug, entity, docId);
      if (!fresh) throw new Error('sale document disappeared after redemption patch');
      // The expected total comes from OUR allocation (target price × units) —
      // deterministic. The document re-read above is kept for the audit, but
      // MUST NOT feed the accrual: MoySklad answers the patch immediately and
      // its `sum` can still be the pre-discount value for a while (observed
      // live 16.12) — accruing on it charges cashback on money the member
      // never paid.
      const qtyById = new Map(
        redeemable.map((position) => [position.positionId, position.quantity]),
      );
      const expectedSumMinor = [...allocation].reduce(
        (sum, [positionId, afterMinor]) =>
          sum + afterMinor * (qtyById.get(positionId) ?? 1),
        0,
      );
      const updatedSumMinor = Math.round(Number(fresh.sum ?? 0));
      if (!Number.isFinite(updatedSumMinor) || updatedSumMinor <= 0) {
        throw new Error('sale document total is unavailable after redemption patch');
      }

      const positionsDetail = [...allocation].map(([positionId, afterMinor]) => {
        const position = redeemable.find((row) => row.positionId === positionId);
        return {
          positionId,
          assortmentId: position?.assortmentId ?? null,
          beforeMinor: position?.currentMinor ?? null,
          afterMinor,
          minPriceMinor: position?.minPriceMinor ?? null,
        };
      });
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'redemption.discount_applied',
        entityType: 'redemption_request',
        entityId: candidate.id,
        eventKey: appliedEventKey,
        details: {
          entity,
          documentId: docId,
          storeId: loyaStoreId,
          memberId: context.memberId,
          pointsRequested: candidate.pointsRequested,
          discountMinor,
          patchedCount: allocation.size,
          updatedSumMinor,
          expectedSumMinor,
          positions: positionsDetail,
        },
      });
      this.logger.log(
        `redemption ${tenant.slug}: ${candidate.pointsRequested} pts confirmed on ${entity}/${docId}; changed=${allocation.size}`,
      );
      // Echo cooldown: MoySklad fires UPDATE for the document we just rewrote.
      this.lastAppliedAt.set(docKey, Date.now());
      if (this.lastAppliedAt.size > 10_000) this.lastAppliedAt.clear();
      return {
        redemptionRequestId: candidate.id,
        patchedCount: allocation.size,
        discountMinor,
        updatedSumMinor: expectedSumMinor,
        note: `redemption discount on ${allocation.size} positions`,
      };
    } catch (error) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'redemption.discount_failed',
        entityType: 'redemption_request',
        entityId: candidate.id,
        details: {
          entity,
          documentId: docId,
          storeId: loyaStoreId,
          memberId: context.memberId,
          pointsRequested: candidate.pointsRequested,
          discountMinor,
          error: (error instanceof Error ? error.message : 'unknown').slice(0, 500),
          retryScheduled: true,
        },
      });
      throw error;
    }
  }

  private async minPriceMap(
    tenantId: string,
    positions: MsSalePosition[],
  ): Promise<Map<string, number>> {
    const ids = [
      ...new Set(
        positions
          .map((position) => this.uuidFromHref(position.assortment?.meta?.href))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({
        externalId: moyskladProducts.externalId,
        minPriceMinor: moyskladProducts.minPriceMinor,
      })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          isNull(moyskladProducts.archivedAt),
          inArray(moyskladProducts.externalId, ids),
        ),
      );
    return new Map(
      rows
        .filter((row) => row.minPriceMinor !== null)
        .map((row) => [row.externalId, Number(row.minPriceMinor)]),
    );
  }

  /** Extracts the trailing UUID from a MoySklad meta.href. */
  private uuidFromHref(href: string | undefined): string | null {
    if (!href) return null;
    const match =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(href);
    return match ? match[0] : null;
  }
}
