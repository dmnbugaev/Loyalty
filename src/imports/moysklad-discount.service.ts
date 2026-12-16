import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service.js';
import { DB, type Db } from '../database/database.module.js';
import { moyskladProducts, promotionApplications } from '../database/schema.js';
import { MoySkladClient, type MsSalePosition } from './moysklad.client.js';
import {
  discountPercentForTarget,
  effectivePriceMinor,
  hasActiveDiscountPromotions,
  positionFixedDiscountMinor,
  selectActiveDiscount,
  targetPositionPriceMinor,
  type DiscountPromotionSelection,
  type DiscountSelection,
  type RejectedDiscountPromotion,
} from '../promotions/discount-engine.js';
import type { ReceiptItem } from '../promotions/promotion-conditions.js';

export const MOYSKLAD_DISCOUNT_APPLY_EVENT = 'moysklad.discount_apply';

function uuidFromHref(href: string | undefined): string | null {
  if (!href) return null;
  const match =
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(href);
  return match ? match[0] : null;
}

export interface DiscountPositionChange {
  positionId: string;
  assortmentId: string | null;
  beforeMinor: number;
  afterMinor: number;
  /** MoySklad position `discount` percent that yields afterMinor (ADR 0027). */
  discountPercent: number;
  minPriceMinor: number | null;
}

export interface DiscountPatchResult {
  patchedCount: number;
  updatedSumMinor: number | null;
  percent: number;
  note: string;
  promotions: DiscountPromotionSelection[];
  positions: DiscountPositionChange[];
}

export interface DiscountApplyContext {
  saleAt?: Date;
  attempt?: number;
  memberId?: string;
}

export class DiscountApplyError extends Error {
  constructor(
    public readonly originalError: unknown,
    public readonly promotions: DiscountPromotionSelection[],
  ) {
    super(originalError instanceof Error ? originalError.message : 'unknown');
    this.name = 'DiscountApplyError';
  }
}

@Injectable()
export class MoyskladDiscountService {
  private readonly logger = new Logger(MoyskladDiscountService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly audit: AuditService,
  ) {}

  async applyForSaleDoc(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    docId: string,
    loyaStoreId: string,
    context: DiscountApplyContext = {},
  ): Promise<DiscountPatchResult> {
    const empty = (note: string): DiscountPatchResult => ({
      patchedCount: 0,
      updatedSumMinor: null,
      percent: 0,
      note,
      promotions: [],
      positions: [],
    });
    if (process.env.MOYSKLAD_DISCOUNT_ENABLED === 'false') {
      return empty('discount patch disabled');
    }

    let discount: DiscountSelection = {
      percent: 0,
      promotions: [],
      rejected: [],
    };
    let changes: DiscountPositionChange[] = [];
    try {
      // Cheap probe first: no active discount promotions — no MoySklad GET.
      if (
        !(await hasActiveDiscountPromotions(
          this.db,
          tenant.id,
          loyaStoreId,
          context.saleAt ?? new Date(),
        ))
      ) {
        return empty('no active discount promotions');
      }

      const doc = await this.moysklad.saleDocumentById(
        tenant.slug,
        entity,
        docId,
        'expand=positions',
      );
      if (!doc)
        throw new Error('sale document disappeared while applying discount');
      const positions = doc.positions?.rows ?? [];
      if (positions.length === 0)
        throw new Error('sale document has no positions');
      const items: ReceiptItem[] = positions.flatMap((position) => {
        const assortmentId = uuidFromHref(position.assortment?.meta?.href);
        const quantity = Number(position.quantity ?? 0);
        return assortmentId && Number.isFinite(quantity) && quantity > 0
          ? [{ externalId: assortmentId, quantity }]
          : [];
      });

      discount = await selectActiveDiscount(
        this.db,
        tenant.id,
        loyaStoreId,
        context.saleAt ?? new Date(),
        { memberId: context.memberId ?? null, items },
      );
      await this.recordRejected(tenant.id, discount.rejected);
      if (discount.promotions.length === 0)
        return empty('no active discount promotions');

      const percentTotal = discount.promotions.reduce(
        (sum, promotion) => sum + promotion.percent,
        0,
      );
      const minPrices = await this.minPriceMap(tenant.id, positions);
      for (const position of positions) {
        const priceMinor = Math.round(Number(position.price ?? 0));
        const discountRaw = Number(position.discount ?? 0);
        const discountPercent = Number.isFinite(discountRaw) ? discountRaw : 0;
        // Effective price = base price after the position's own discount
        // percent (the discountedPrice field is silently dropped by the
        // MoySklad API, ADR 0027).
        const currentMinor = effectivePriceMinor(priceMinor, discountPercent);
        if (!Number.isFinite(priceMinor)) continue;
        const assortmentId = uuidFromHref(position.assortment?.meta?.href);
        const minPriceMinor = assortmentId
          ? (minPrices.get(assortmentId) ?? null)
          : null;
        const target = targetPositionPriceMinor(
          priceMinor,
          currentMinor,
          minPriceMinor,
          percentTotal,
          positionFixedDiscountMinor(discount.promotions, assortmentId),
        );
        if (target !== null) {
          changes.push({
            positionId: position.id,
            assortmentId,
            beforeMinor: currentMinor,
            afterMinor: target,
            discountPercent: discountPercentForTarget(priceMinor, target) ?? 0,
            minPriceMinor,
          });
        }
      }

      for (const change of changes) {
        await this.moysklad.patchSalePosition(
          tenant.slug,
          entity,
          docId,
          change.positionId,
          {
            discount: change.discountPercent,
          },
        );
      }

      const fresh =
        changes.length > 0
          ? await this.moysklad.saleDocumentById(tenant.slug, entity, docId)
          : doc;
      if (!fresh)
        throw new Error('sale document disappeared after discount patch');
      const updatedSumMinor = Math.round(Number(fresh.sum ?? 0));
      if (!Number.isFinite(updatedSumMinor) || updatedSumMinor <= 0) {
        throw new Error(
          'sale document total is unavailable after discount patch',
        );
      }

      const fixedSummary = discount.promotions
        .filter((promotion) => promotion.kind === 'fixed')
        .map((promotion) => `${promotion.amountMinor / 100}₽`)
        .join('+');
      const result: DiscountPatchResult = {
        patchedCount: changes.length,
        updatedSumMinor,
        percent: percentTotal,
        note:
          changes.length > 0
            ? `${percentTotal}%${fixedSummary ? ` + ${fixedSummary}` : ''} on ${changes.length} positions`
            : 'prices already at or below the promotion target',
        promotions: discount.promotions,
        positions: changes,
      };
      await this.recordSuccess(
        tenant,
        entity,
        docId,
        loyaStoreId,
        result,
        context,
      );
      this.logger.log(
        `discount ${tenant.slug}: ${percentTotal}%${fixedSummary ? `+${fixedSummary}` : ''} confirmed for ${entity}/${docId}; changed=${changes.length}`,
      );
      return result;
    } catch (error) {
      await this.recordFailure(
        tenant,
        entity,
        docId,
        loyaStoreId,
        discount,
        changes,
        context,
        error,
      );
      throw new DiscountApplyError(error, discount.promotions);
    }
  }

  private async recordSuccess(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    docId: string,
    storeId: string,
    result: DiscountPatchResult,
    context: DiscountApplyContext,
  ): Promise<void> {
    for (const promotion of result.promotions) {
      // Per-member limit bookkeeping (ADR 0023): one application per receipt,
      // deduped by the receipt key so webhook/poller/outbox replays never
      // double-count against the limit.
      if (context.memberId) {
        await this.db
          .insert(promotionApplications)
          .values({
            promotionId: promotion.id,
            promotionVersion: promotion.version,
            ledgerEntryId: null,
            receiptKey: `ms:${entity}:${docId}`,
            memberId: context.memberId,
          })
          .onConflictDoNothing();
      }
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'promotion.discount_applied',
        entityType: 'promotion',
        entityId: promotion.id,
        eventKey: `promotion.discount_applied:${entity}:${docId}:${promotion.id}:${promotion.version}:${promotion.kind}`,
        details: {
          promotionVersion: promotion.version,
          kind: promotion.kind,
          percent: promotion.percent,
          amountMinor: promotion.amountMinor,
          targetExternalIds: promotion.targetExternalIds,
          totalPercent: result.percent,
          entity,
          documentId: docId,
          storeId,
          memberId: context.memberId ?? null,
          patchedCount: result.patchedCount,
          updatedSumMinor: result.updatedSumMinor,
          positions: result.positions,
          note: result.note,
        },
      });
    }
  }

  private async recordFailure(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    docId: string,
    storeId: string,
    discount: DiscountSelection,
    positions: DiscountPositionChange[],
    context: DiscountApplyContext,
    error: unknown,
  ): Promise<void> {
    const details = {
      entity,
      documentId: docId,
      storeId,
      memberId: context.memberId ?? null,
      attempt: context.attempt ?? 0,
      totalPercent: discount.percent,
      positions,
      error: (error instanceof Error ? error.message : 'unknown').slice(0, 500),
      retryScheduled: true,
    };
    if (discount.promotions.length === 0) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'moysklad.discount_failed',
        entityType: 'moysklad_sale',
        entityId: docId,
        details,
      });
      return;
    }
    for (const promotion of discount.promotions) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'promotion.discount_failed',
        entityType: 'promotion',
        entityId: promotion.id,
        details: {
          ...details,
          promotionVersion: promotion.version,
          percent: promotion.percent,
        },
      });
    }
  }

  private async recordRejected(
    tenantId: string,
    rejected: RejectedDiscountPromotion[],
  ): Promise<void> {
    for (const promotion of rejected) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId,
        action: 'promotion.rule_rejected',
        entityType: 'promotion',
        entityId: promotion.id,
        eventKey: `promotion.rule_rejected:${promotion.id}:${promotion.version}:${promotion.reason}`,
        details: {
          promotionVersion: promotion.version,
          reason: promotion.reason,
          parameters: promotion.ruleParameters,
        },
      });
    }
  }

  private async minPriceMap(
    tenantId: string,
    positions: MsSalePosition[],
  ): Promise<Map<string, number>> {
    const ids = [
      ...new Set(
        positions
          .map((position) => uuidFromHref(position.assortment?.meta?.href))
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
}
