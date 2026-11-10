import { Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { LedgerService } from "./ledger.service.js";

/** Periodic housekeeping: closes overdue redemption requests. */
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
}
