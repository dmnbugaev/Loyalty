import { Inject, Injectable, Logger } from '@nestjs/common';
import { BadRequestException } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import { outboxEvents } from '../database/schema.js';

export type OutboxHandler = (
  payload: Record<string, unknown>,
  context: { attempt: number },
) => Promise<void>;

const BATCH = 10;
const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 5_000;
/** Upper bound of one scoped retry run — re-run to continue a bigger backlog. */
const RETRY_LIMIT = 500;

export interface OutboxRetryItem {
  id: string;
  memberId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
}

export interface OutboxRetryReport {
  eventType: string;
  tenantId: string;
  dryRun: boolean;
  /** Failed events the scope currently holds. */
  matched: number;
  /** Reset to pending (0 on dry-run). */
  retried: number;
  items: OutboxRetryItem[];
}

/**
 * Transactional outbox (ADR: reliable delivery of important events).
 * Events are committed together with the business change; this worker
 * delivers them with retries and exponential backoff, claiming rows with
 * FOR UPDATE SKIP LOCKED so multiple instances do not double-send.
 */
@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly handlers = new Map<string, OutboxHandler>();
  private running = false;

  constructor(@Inject(DB) private readonly db: Db) {}

  registerHandler(eventType: string, handler: OutboxHandler): void {
    this.handlers.set(eventType, handler);
  }

  async enqueue(input: {
    eventType: string;
    payload: Record<string, unknown>;
    dedupeKey?: string;
  }) {
    const query = this.db
      .insert(outboxEvents)
      .values({
        eventType: input.eventType,
        payload: input.payload,
        dedupeKey: input.dedupeKey ?? null,
      })
      .returning();
    const [inserted] = input.dedupeKey
      ? await query.onConflictDoNothing({
          target: outboxEvents.dedupeKey,
          where: sql`${outboxEvents.dedupeKey} is not null and ${outboxEvents.status} in ('pending', 'processing', 'failed')`,
        })
      : await query;
    if (inserted) return inserted;
    const [existing] = await this.db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.dedupeKey, input.dedupeKey!),
          inArray(outboxEvents.status, ['pending', 'processing', 'failed']),
        ),
      )
      .limit(1);
    if (!existing)
      throw new Error(
        `Outbox dedupe conflict without an active row: ${input.dedupeKey}`,
      );
    return existing;
  }

  /** Processes pending events now (called by the interval job and after enqueue). */
  async kick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const events = await this.claimBatch();
        if (events.length === 0) break;
        for (const event of events) {
          await this.deliver(
            event.id,
            event.eventType,
            event.payload as Record<string, unknown>,
            event.attempts,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async claimBatch() {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.status, 'pending'),
            lte(outboxEvents.nextAttemptAt, new Date()),
          ),
        )
        .orderBy(asc(outboxEvents.createdAt))
        .limit(BATCH)
        .for('update', { skipLocked: true });
      if (rows.length === 0) return [];
      for (const row of rows) {
        await tx
          .update(outboxEvents)
          .set({ status: 'processing' })
          .where(eq(outboxEvents.id, row.id));
      }
      return rows;
    });
  }

  private async deliver(
    id: string,
    eventType: string,
    payload: Record<string, unknown>,
    attempts: number,
  ): Promise<void> {
    const handler = this.handlers.get(eventType);
    try {
      if (!handler) {
        // Unknown types (e.g. future consumer events) are logged and closed;
        // stage E attaches real consumers.
        this.logger.debug(`no handler for ${eventType}, marking sent`);
      } else {
        await handler(payload, { attempt: attempts + 1 });
      }
      await this.db
        .update(outboxEvents)
        .set({ status: 'sent', sentAt: new Date(), lastError: null })
        .where(eq(outboxEvents.id, id));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown';
      const nextAttempts = attempts + 1;
      const failed = nextAttempts >= MAX_ATTEMPTS;
      await this.db
        .update(outboxEvents)
        .set({
          status: failed ? 'failed' : 'pending',
          attempts: nextAttempts,
          nextAttemptAt: new Date(
            Date.now() +
              Math.min(2 ** nextAttempts * BASE_BACKOFF_MS, 30 * 60_000),
          ),
          lastError: message.slice(0, 500),
        })
        .where(eq(outboxEvents.id, id));
      this.logger.warn(
        `outbox ${eventType} ${failed ? 'failed permanently' : `retry ${nextAttempts}/${MAX_ATTEMPTS}`}: ${message}`,
      );
    }
  }

  /** Housekeeping: drops successfully sent events older than a day. */
  async cleanupSent(): Promise<void> {
    await this.db.execute(
      sql`delete from outbox_events where status = 'sent' and sent_at < now() - interval '1 day'`,
    );
  }

  /**
   * Scoped manual recovery of permanently failed events (e.g. the MoySklad
   * create-412 outage): lists the failed events of one event type within one
   * tenant (dry-run) or resets them to pending after the root cause is fixed
   * (apply). Only event types with a registered handler are retryable — the
   * handlers are idempotent (every write re-checks state), so re-delivery is
   * safe. Other tenants and other event types are never touched; the worker
   * picks the reset rows up on its regular interval.
   */
  async retryFailed(
    eventType: string,
    options: { tenantId: string; dryRun?: boolean },
  ): Promise<OutboxRetryReport> {
    if (!this.handlers.has(eventType)) {
      throw new BadRequestException(
        `no registered handler for ${eventType} — refusing to retry`,
      );
    }
    const dryRun = options.dryRun ?? true;
    const rows = await this.db
      .select({
        id: outboxEvents.id,
        payload: outboxEvents.payload,
        attempts: outboxEvents.attempts,
        lastError: outboxEvents.lastError,
        createdAt: outboxEvents.createdAt,
      })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.eventType, eventType),
          eq(outboxEvents.status, 'failed'),
          sql`${outboxEvents.payload}->>'tenantId' = ${options.tenantId}`,
        ),
      )
      .orderBy(asc(outboxEvents.createdAt))
      .limit(RETRY_LIMIT);
    const items: OutboxRetryItem[] = rows.map((row) => ({
      id: row.id,
      memberId: (row.payload as { memberId?: string }).memberId ?? null,
      attempts: row.attempts,
      lastError: row.lastError,
      createdAt: row.createdAt,
    }));
    if (dryRun || rows.length === 0) {
      return {
        eventType,
        tenantId: options.tenantId,
        dryRun,
        matched: rows.length,
        retried: 0,
        items: dryRun ? items : [],
      };
    }
    // ONE atomic statement: the status guard re-checks every row at write
    // time, so an event a worker delivered between our read and this update
    // is NOT reset; RETURNING reports only the rows actually retried.
    const updated = await this.db
      .update(outboxEvents)
      .set({
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        sentAt: null,
      })
      .where(
        and(
          inArray(
            outboxEvents.id,
            rows.map((row) => row.id),
          ),
          eq(outboxEvents.status, 'failed'),
        ),
      )
      .returning({
        id: outboxEvents.id,
        payload: outboxEvents.payload,
        attempts: outboxEvents.attempts,
        lastError: outboxEvents.lastError,
        createdAt: outboxEvents.createdAt,
      });
    this.logger.log(
      `outbox retry ${eventType} tenant ${options.tenantId}: ${updated.length} of ${rows.length} failed events reset to pending`,
    );
    return {
      eventType,
      tenantId: options.tenantId,
      dryRun,
      matched: rows.length,
      retried: updated.length,
      items: updated.map((row) => ({
        id: row.id,
        memberId: (row.payload as { memberId?: string }).memberId ?? null,
        attempts: row.attempts,
        lastError: row.lastError,
        createdAt: row.createdAt,
      })),
    };
  }

  @Interval(3000)
  private async scheduledKick(): Promise<void> {
    try {
      await this.kick();
    } catch (error) {
      this.logger.error(
        `outbox worker failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  @Interval(60 * 60 * 1000)
  private async scheduledCleanup(): Promise<void> {
    try {
      await this.cleanupSent();
    } catch {
      // Cleanup is best-effort.
    }
  }
}
