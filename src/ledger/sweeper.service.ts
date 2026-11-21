import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression, Interval } from "@nestjs/schedule";
import { LedgerService } from "./ledger.service.js";

/** Periodic housekeeping: overdue requests and expiring point lots. */
@Injectable()
export class SweeperService {
  private readonly logger = new Logger(SweeperService.name);

  constructor(private readonly ledger: LedgerService) {}

  @Interval(30_000)
  async expireOverdueRedemptions(): Promise<void> {
    try {
      const count = await this.ledger.expireDue();
      if (count > 0) {
        this.logger.log(`expired ${count} overdue redemption request(s)`);
      }
    } catch (error) {
      this.logger.error(
        `redemption sweeper failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }

  /** Points live three calendar months; overdue lots burn hourly (ADR 0007). */
  @Cron(CronExpression.EVERY_HOUR)
  async expireDuePointLots(): Promise<void> {
    try {
      const result = await this.ledger.expireDueLots();
      if (result.accounts > 0) {
        this.logger.log(
          `expired ${result.pointsExpired} point(s) across ${result.accounts} account(s)`,
        );
      }
    } catch (error) {
      this.logger.error(
        `point expiry sweeper failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }
}
