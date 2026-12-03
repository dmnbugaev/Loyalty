import { Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { Inject } from "@nestjs/common";
import { DB, type Db } from "../database/database.module.js";
import { domainEvents } from "../database/schema.js";
import { OutboxService } from "./outbox.service.js";

/** Every ledger entry type produces a points.<entryType> outbox event. */
const POINTS_EVENT_TYPES = [
  "points.accrual",
  "points.redemption",
  "points.refund",
  "points.adjustment",
  "points.expire",
  "points.import_opening",
] as const;

type PointsPayload = {
  tenantId?: string;
  entryId?: string;
};

/**
 * Archives points.* events into the immutable domain_events table (ADR 0015).
 * The outbox drops delivered rows after a day; this consumer preserves the
 * event history for future analytics and notifications.
 */
@Injectable()
export class DomainEventsService implements OnModuleInit {
  private readonly logger = new Logger(DomainEventsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    for (const eventType of POINTS_EVENT_TYPES) {
      this.outbox.registerHandler(eventType, (payload) =>
        this.archive(eventType, payload as PointsPayload),
      );
    }
  }

  private async archive(
    eventType: (typeof POINTS_EVENT_TYPES)[number],
    payload: PointsPayload,
  ): Promise<void> {
    if (!payload.tenantId || !payload.entryId) {
      // Old-format events (pre-ADR 0015) lack tenantId; skip rather than fail.
      this.logger.warn(`outbox ${eventType} payload missing tenantId/entryId, skipping archive`);
      return;
    }
    await this.db.insert(domainEvents).values({
      tenantId: payload.tenantId,
      eventType,
      payload: payload as Record<string, unknown>,
      ledgerEntryId: payload.entryId,
    });
  }
}
