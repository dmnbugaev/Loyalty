import { Inject, Injectable, Logger, forwardRef } from "@nestjs/common";
import { Cron, CronExpression, Interval } from "@nestjs/schedule";
import { MemberRegistrationsService } from "../members/member-registrations.service.js";
import { LedgerService } from "./ledger.service.js";

/** Periodic housekeeping: overdue requests and expiring point lots. */
@Injectable()
export class SweeperService {
  private readonly logger = new Logger(SweeperService.name);

  constructor(
    private readonly ledger: LedgerService,
    @Inject(forwardRef(() => MemberRegistrationsService))
    private readonly registrations: MemberRegistrationsService,
  ) {}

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
    // Confirmed-but-unbound redemptions have already burned their points:
    // when no MoySklad receipt binds within the 24 h window (17.12 приёмка,
    // ручной процесс кассира), refund them — otherwise the spent points
    // hang on the request forever until someone cancels it by hand.
    try {
      const refunded = await this.ledger.cancelStaleConfirmedRedemptions();
      if (refunded > 0) {
        this.logger.log(
          `auto-cancelled ${refunded} confirmed redemption(s) without a receipt after 24 h — points returned`,
        );
      }
    } catch (error) {
      this.logger.error(
        `stale redemption sweeper failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }

  /** Pending cashier registrations die quietly when their TTL passes. */
  @Interval(30_000)
  async expireOverdueRegistrations(): Promise<void> {
    try {
      await this.registrations.expireOverdue();
    } catch (error) {
      this.logger.error(
        `registration sweeper failed: ${error instanceof Error ? error.message : "unknown"}`,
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
