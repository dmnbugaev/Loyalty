import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { systemChecks, tenants as tenantsTable } from "../database/schema.js";
import { LedgerService } from "../ledger/ledger.service.js";

export const LEDGER_CHECK_KIND = "ledger_reconciliation";

/**
 * Scheduled self-checks: nightly ledger reconciliation (balances = Σ entries
 * = Σ active lots) per tenant, stored in system_checks and surfaced in the
 * cutover readiness report. A failing check is a loud log line — the CHECK
 * chain makes balance drift impossible for normal writes, so a mismatch
 * means someone touched the data outside the ledger.
 */
@Injectable()
export class NightlyChecksService {
  private readonly logger = new Logger(NightlyChecksService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
  ) {}

  /** Runs every tenant reconciliation and records the outcome. */
  async runLedgerReconciliation(): Promise<void> {
    const targets = await this.db
      .select({ id: tenantsTable.id, slug: tenantsTable.slug })
      .from(tenantsTable)
      .where(eq(tenantsTable.status, "active"));
    for (const target of targets) {
      const report = await this.ledger.reconciliation(target.id);
      const ok = report.mismatchCount === 0 && report.lotsMismatchCount === 0;
      await this.db.insert(systemChecks).values({
        kind: LEDGER_CHECK_KIND,
        tenantId: target.id,
        ok,
        details: {
          accountsChecked: report.accountsChecked,
          mismatchCount: report.mismatchCount,
          lotsMismatchCount: report.lotsMismatchCount,
          mismatches: report.mismatches.slice(0, 10),
          lotsMismatches: report.lotsMismatches.slice(0, 10),
        },
      });
      if (!ok) {
        this.logger.error(
          `ledger reconciliation FAILED for ${target.slug}: ${report.mismatchCount} balance mismatches, ` +
            `${report.lotsMismatchCount} lot mismatches — see system_checks for samples`,
        );
      }
    }
  }

  /** 04:00, after the 03:30 backup: the nightly snapshot covers pre-check state. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  private async scheduled(): Promise<void> {
    try {
      await this.runLedgerReconciliation();
    } catch (error) {
      this.logger.error(
        `nightly checks failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }
}
