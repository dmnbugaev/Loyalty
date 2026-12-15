import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { createHash } from "node:crypto";
import { and, asc, eq, ilike, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { moyskladProducts, tenants } from "../database/schema.js";
import { MoySkladClient } from "./moysklad.client.js";

export interface CatalogSyncReport {
  tenantId: string;
  created: number;
  updated: number;
  unchanged: number;
  archived: number;
  dryRun: boolean;
}

/**
 * Keeps a local snapshot of the MoySklad product catalog (ADR 0008). The
 * snapshot carries each product's minimum price, which caps bonus
 * redemptions per basket line — МойСклад stays the source of truth, Loya
 * only mirrors what the redemption check needs.
 */
@Injectable()
export class MoyskladCatalogService {
  private readonly logger = new Logger(MoyskladCatalogService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
  ) {}

  /** Full catalog pull for one network. Idempotent; skips unchanged rows. */
  async syncTenant(tenantSlug: string, tenantId: string, dryRun = false): Promise<CatalogSyncReport> {
    const report: CatalogSyncReport = {
      tenantId,
      created: 0,
      updated: 0,
      unchanged: 0,
      archived: 0,
      dryRun,
    };
    const seen = new Set<string>();

    for await (const product of this.moysklad.products(tenantSlug)) {
      seen.add(product.externalId);
      const dataHash = catalogHash(product);

      const [existing] = await this.db
        .select({ id: moyskladProducts.id, dataHash: moyskladProducts.dataHash })
        .from(moyskladProducts)
        .where(
          and(
            eq(moyskladProducts.tenantId, tenantId),
            eq(moyskladProducts.externalId, product.externalId),
          ),
        )
        .limit(1);

      if (existing && existing.dataHash === dataHash) {
        report.unchanged += 1;
        // Revive if it was archived and came back.
        if (!dryRun) await this.reviveIfArchived(existing.id);
        continue;
      }

      if (dryRun) {
        report[existing ? "updated" : "created"] += 1;
        continue;
      }

      if (existing) {
        await this.db
          .update(moyskladProducts)
          .set({
            name: product.name,
            article: product.article,
            groupName: product.groupName,
            minPriceMinor: product.minPriceMinor,
            salePriceMinor: product.salePriceMinor,
            dataHash,
            archivedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(moyskladProducts.id, existing.id));
        report.updated += 1;
      } else {
        await this.db.insert(moyskladProducts).values({
          tenantId,
          externalId: product.externalId,
          name: product.name,
          article: product.article,
          groupName: product.groupName,
          minPriceMinor: product.minPriceMinor,
          salePriceMinor: product.salePriceMinor,
          dataHash,
        });
        report.created += 1;
      }
    }

    // Products that disappeared from MoySklad get archived, never deleted:
    // past redemption baskets reference them.
    if (dryRun) {
      report.archived = await this.countStale(tenantId, seen);
    } else {
      const stale = await this.db
        .update(moyskladProducts)
        .set({ archivedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(moyskladProducts.tenantId, tenantId),
            isNull(moyskladProducts.archivedAt),
            notInArray(moyskladProducts.externalId, [...seen]),
          ),
        )
        .returning({ id: moyskladProducts.id });
      report.archived = stale.length;
    }

    return report;
  }

  async listForTenant(
    tenantId: string,
    search: string | undefined,
    limit = 50,
    group?: string,
    externalIds?: string[],
  ): Promise<
    {
      id: string;
      externalId: string;
      name: string;
      article: string | null;
      groupName: string | null;
      minPriceMinor: number | null;
      salePriceMinor: number | null;
      archivedAt: Date | null;
    }[]
  > {
    const filters = [eq(moyskladProducts.tenantId, tenantId)];
    if (search) {
      const searchFilter = or(
        ilike(moyskladProducts.name, `%${search}%`),
        ilike(moyskladProducts.article, `%${search}%`),
      );
      if (searchFilter) filters.push(searchFilter);
    }
    if (group) filters.push(eq(moyskladProducts.groupName, group));
    // Exact product ids (promotion drawer resolves names for stored lists).
    if (externalIds?.length) {
      filters.push(inArray(moyskladProducts.externalId, externalIds));
    }
    return this.db
      .select({
        id: moyskladProducts.id,
        externalId: moyskladProducts.externalId,
        name: moyskladProducts.name,
        article: moyskladProducts.article,
        groupName: moyskladProducts.groupName,
        minPriceMinor: moyskladProducts.minPriceMinor,
        salePriceMinor: moyskladProducts.salePriceMinor,
        archivedAt: moyskladProducts.archivedAt,
      })
      .from(moyskladProducts)
      .where(and(...filters))
      .orderBy(asc(moyskladProducts.name))
      .limit(Math.min(Math.max(limit, 1), 100));
  }

  /** Distinct product group names — the РМК "Группы" side panel. */
  async groupsForTenant(tenantId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ groupName: moyskladProducts.groupName })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          isNull(moyskladProducts.archivedAt),
          sql`${moyskladProducts.groupName} is not null and ${moyskladProducts.groupName} <> ''`,
        ),
      )
      .orderBy(asc(moyskladProducts.groupName));
    return rows.map((row) => row.groupName).filter((name): name is string => Boolean(name));
  }

  /** Point-wise upsert used by the product webhook (ADR 0008). */
  async upsertOne(
    tenantId: string,
    product: {
      externalId: string;
      name: string;
      article: string | null;
      groupName: string | null;
      minPriceMinor: number | null;
      salePriceMinor: number | null;
    },
  ): Promise<"created" | "updated" | "unchanged"> {
    const dataHash = catalogHash(product);
    const [existing] = await this.db
      .select({ id: moyskladProducts.id, dataHash: moyskladProducts.dataHash })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          eq(moyskladProducts.externalId, product.externalId),
        ),
      )
      .limit(1);

    if (existing && existing.dataHash === dataHash) {
      await this.reviveIfArchived(existing.id);
      return "unchanged";
    }
    if (existing) {
      await this.db
        .update(moyskladProducts)
        .set({
          name: product.name,
          article: product.article,
          groupName: product.groupName,
          minPriceMinor: product.minPriceMinor,
          salePriceMinor: product.salePriceMinor,
          dataHash,
          archivedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(moyskladProducts.id, existing.id));
      return "updated";
    }
    await this.db.insert(moyskladProducts).values({ tenantId, ...product, dataHash });
    return "created";
  }

  /**
   * Products referenced by a basket: id → row, scoped to the tenant and
   * not archived. Unknown ids are reported by the caller as a 404.
   */
  async byIdsForTenant(tenantId: string, ids: string[]) {
    if (ids.length === 0) return [];
    return this.db
      .select()
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          isNull(moyskladProducts.archivedAt),
          inArray(moyskladProducts.id, ids),
        ),
      );
  }

  /** Nightly refresh for every active network that has a token configured. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async scheduledSync(): Promise<void> {
    const active = await this.db
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.status, "active"));
    for (const tenant of active) {
      try {
        const report = await this.syncTenant(tenant.slug, tenant.id);
        this.logger.log(
          `catalog sync ${tenant.slug}: +${report.created} new, ${report.updated} updated, ${report.archived} archived`,
        );
      } catch (error) {
        // A network without a token (ProHook lives in Teyca) is not an error.
        const message = error instanceof Error ? error.message : "unknown";
        this.logger.warn(`catalog sync ${tenant.slug} skipped: ${message}`);
      }
    }
  }

  private async reviveIfArchived(id: string): Promise<void> {
    await this.db
      .update(moyskladProducts)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(and(eq(moyskladProducts.id, id), sql`${moyskladProducts.archivedAt} is not null`));
  }

  private async countStale(tenantId: string, seen: Set<string>): Promise<number> {
    const rows = await this.db
      .select({ id: moyskladProducts.id })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          isNull(moyskladProducts.archivedAt),
          notInArray(moyskladProducts.externalId, [...seen]),
        ),
      );
    return rows.length;
  }
}

function catalogHash(product: {
  name: string;
  article: string | null;
  groupName: string | null;
  minPriceMinor: number | null;
  salePriceMinor: number | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        product.name,
        product.article,
        product.groupName,
        product.minPriceMinor,
        product.salePriceMinor,
      ]),
    )
    .digest("hex");
}
