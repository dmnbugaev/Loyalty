import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { AuditService } from "../audit/audit.service.js";
import { moyskladProducts } from "../database/schema.js";
import {
  MoySkladClient,
  type MsSalePosition,
} from "./moysklad.client.js";
import {
  selectActiveDiscount,
  targetPositionPriceMinor,
  type RejectedDiscountPromotion,
} from "../promotions/discount-engine.js";

/** Extracts the trailing UUID from a MoySklad meta.href. */
function uuidFromHref(href: string | undefined): string | null {
  if (!href) return null;
  const match = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(href);
  return match ? match[0] : null;
}

export interface DiscountPatchResult {
  /** Positions rewritten (0 = nothing touched). */
  patchedCount: number;
  /** Document total after the patch, kopecks; null when not re-read. */
  updatedSumMinor: number | null;
  /** Applied discount percent. */
  percent: number;
  note: string;
}

/**
 * Automatic receipt discounts (ADR 0016): a discount_percent promotion is
 * written straight into the MoySklad sale document — the customer sees the
 * discounted price at the till, not just extra points.
 *
 * The patch is recompute-and-diff: for every position Loya computes the
 * target price from the base price, skips positions already at or below it
 * (the cashier's deeper manual discount wins), and only PUTs the positions
 * that actually change. Replayed webhooks and poller re-reads therefore
 * converge without patch loops.
 */
@Injectable()
export class MoyskladDiscountService {
  private readonly logger = new Logger(MoyskladDiscountService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly audit: AuditService,
  ) {}

  /**
   * Applies active discount promotions to the sale document. Returns the
   * document total after the patch so the caller accrues on the real,
   * discounted sum. Throws MoySklad API failures — the caller decides
   * whether to continue without the discount.
   */
  async applyForSaleDoc(
    tenant: { id: string; slug: string },
    entity: "demand" | "retaildemand",
    docId: string,
    loyaStoreId: string,
    saleAt = new Date(),
  ): Promise<DiscountPatchResult> {
    const disabled = process.env.MOYSKLAD_DISCOUNT_ENABLED === "false";
    if (disabled) {
      return { patchedCount: 0, updatedSumMinor: null, percent: 0, note: "discount patch disabled" };
    }

    const discount = await selectActiveDiscount(this.db, tenant.id, loyaStoreId, saleAt);
    await this.recordRejected(tenant.id, discount.rejected);
    if (discount.percent <= 0) {
      return { patchedCount: 0, updatedSumMinor: null, percent: 0, note: "no active discount promotions" };
    }

    const doc = await this.moysklad.saleDocumentById(tenant.slug, entity, docId, "expand=positions");
    if (!doc) {
      return { patchedCount: 0, updatedSumMinor: null, percent: discount.percent, note: "document disappeared" };
    }
    const positions = doc.positions?.rows ?? [];
    if (positions.length === 0) {
      return { patchedCount: 0, updatedSumMinor: null, percent: discount.percent, note: "no positions" };
    }

    const minPrices = await this.minPriceMap(tenant.id, positions);
    const changes: { positionId: string; discountedPriceMinor: number }[] = [];
    for (const position of positions) {
      const priceMinor = Math.round(Number(position.price ?? 0));
      const currentMinor = Math.round(
        Number(position.discountedPrice ?? position.price ?? 0),
      );
      if (!Number.isFinite(priceMinor) || !Number.isFinite(currentMinor)) continue;
      const productUuid = uuidFromHref(position.assortment?.meta?.href);
      const minPriceMinor = productUuid ? (minPrices.get(productUuid) ?? null) : null;
      const target = targetPositionPriceMinor(
        priceMinor,
        currentMinor,
        minPriceMinor,
        discount.percent,
      );
      if (target !== null) {
        changes.push({ positionId: position.id, discountedPriceMinor: target });
      }
    }

    if (changes.length === 0) {
      return {
        patchedCount: 0,
        updatedSumMinor: null,
        percent: discount.percent,
        note: "prices already at or below the promotion target",
      };
    }

    for (const change of changes) {
      await this.moysklad.patchSalePosition(tenant.slug, entity, docId, change.positionId, {
        discountedPrice: change.discountedPriceMinor,
      });
    }
    this.logger.log(
      `discount ${tenant.slug}: ${discount.percent}% applied to ${changes.length}/${positions.length} positions of ${entity}/${docId}`,
    );

    // The document total changed — the caller accrues on the fresh sum.
    const fresh = await this.moysklad.saleDocumentById(tenant.slug, entity, docId);
    return {
      patchedCount: changes.length,
      updatedSumMinor: fresh ? Math.round(Number(fresh.sum ?? 0)) : null,
      percent: discount.percent,
      note: `${discount.percent}% on ${changes.length} positions`,
    };
  }

  private async recordRejected(
    tenantId: string,
    rejected: RejectedDiscountPromotion[],
  ): Promise<void> {
    for (const promotion of rejected) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId,
        action: "promotion.rule_rejected",
        entityType: "promotion",
        entityId: promotion.id,
        eventKey: `promotion.rule_rejected:${promotion.id}:${promotion.version}`,
        details: {
          promotionVersion: promotion.version,
          reason: "invalid_rule_parameters",
          parameters: promotion.ruleParameters,
        },
      });
    }
  }

  /** Минимальные цены of the sold goods, keyed by the MoySklad product id. */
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
    // The catalog keys goods by the MoySklad uuid in external_id (the PK is
    // a local uuidv7) — that is what position.assortment references.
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
