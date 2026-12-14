import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import { auditLogs } from '../database/schema.js';
import type { AuthenticatedEmployee } from '../auth/decorators/current-employee.decorator.js';

export type AuditActor = AuthenticatedEmployee | { system: true };

export interface AuditEntry {
  tenantId?: string | null;
  actor: AuditActor;
  action: string;
  entityType?: string;
  entityId?: string | null;
  details?: unknown;
  eventKey?: string;
  ip?: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  /** Best-effort audit used by the existing, non-promotion admin mutations. */
  record(entry: AuditEntry): void {
    void this.db
      .insert(auditLogs)
      .values(this.values(entry))
      .catch((error: unknown) => {
        this.logger.error(
          `audit write failed for ${entry.action}: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      });
  }

  /** Required audit: the caller's transaction rolls back when this insert fails. */
  async recordTx(tx: Db, entry: AuditEntry): Promise<void> {
    const query = tx.insert(auditLogs).values(this.values(entry));
    if (entry.eventKey) {
      await query.onConflictDoNothing({
        target: auditLogs.eventKey,
        where: sql`${auditLogs.eventKey} is not null`,
      });
      return;
    }
    await query;
  }

  /** Awaited integration audit; event keys make repeated outcomes idempotent. */
  async recordAsync(entry: AuditEntry): Promise<void> {
    await this.recordTx(this.db, entry);
  }

  private values(entry: AuditEntry) {
    const actorId = 'system' in entry.actor ? null : entry.actor.id;
    const actorType: 'employee' | 'system' =
      'system' in entry.actor ? 'system' : 'employee';
    return {
      tenantId: entry.tenantId ?? null,
      actorType,
      actorId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      details: (entry.details ?? null) as Record<string, unknown> | null,
      eventKey: entry.eventKey ?? null,
      ip: entry.ip ?? null,
    };
  }
}
