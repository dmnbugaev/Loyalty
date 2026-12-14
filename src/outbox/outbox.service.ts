import { Inject, Injectable, Logger } from '@nestjs/common';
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
