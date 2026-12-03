import { Inject, Injectable, Logger } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { stores } from "../database/schema.js";
import { MoySkladClient } from "./moysklad.client.js";

export interface StoreSyncReport {
  slug: string;
  dryRun: boolean;
  /** Warehouses the account returned (archived included). */
  total: number;
  /** Skipped: archived in MoySklad, not a live sales point. */
  skippedArchived: number;
  /** Already mapped via stores.external_id. */
  matched: number;
  /** Created (or, on dryRun, would be created). */
  created: number;
  /** Names of what was (or would be) created, for admin review. */
  samples: string[];
}

/**
 * Mirrors the account's MoySklad warehouses into Loya stores by external_id
 * (ADR 0014): the accrual bridge resolves a sale document's store through
 * stores.external_id, so an unmapped warehouse means skipped sales. Creating
 * the missing ones removes the manual mapping step (ADR 0013 cutover step 3).
 * Existing stores are never touched; names/addresses stay admin-edited.
 */
@Injectable()
export class MoyskladStoreSyncService {
  private readonly logger = new Logger(MoyskladStoreSyncService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
  ) {}

  async syncStores(
    tenant: { id: string; slug: string },
    options: { dryRun?: boolean } = {},
  ): Promise<StoreSyncReport> {
    const dryRun = options.dryRun ?? true;
    const report: StoreSyncReport = {
      slug: tenant.slug,
      dryRun,
      total: 0,
      skippedArchived: 0,
      matched: 0,
      created: 0,
      samples: [],
    };

    const known = await this.db
      .select({ externalId: stores.externalId })
      .from(stores)
      .where(eq(stores.tenantId, tenant.id));
    const knownIds = new Set(known.map((row) => row.externalId));

    for await (const row of this.moysklad.stores(tenant.slug)) {
      report.total += 1;
      if (row.archived) {
        report.skippedArchived += 1;
        continue;
      }
      if (knownIds.has(row.id)) {
        report.matched += 1;
        continue;
      }
      report.created += 1;
      const name = row.name?.trim() || row.id;
      if (report.samples.length < 20) report.samples.push(name);
      if (!dryRun) {
        // address/city are notNull in Loya; MoySklad warehouses may carry no
        // address — placeholders that admins can fill in later.
        await this.db
          .insert(stores)
          .values({
            tenantId: tenant.id,
            externalId: row.id,
            name,
            address: row.address?.trim() || "—",
            city: "—",
          })
          .onConflictDoNothing();
      }
    }
    if (!dryRun && report.created > 0) {
      this.logger.log(`stores ${tenant.slug}: created ${report.created} from MoySklad`);
    }
    return report;
  }
}
