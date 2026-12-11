import { Inject, Injectable, Logger } from '@nestjs/common';
import { DB, type Db } from '../database/database.module.js';
import { auditLogs } from '../database/schema.js';
import type { AuthenticatedEmployee } from '../auth/decorators/current-employee.decorator.js';

export type AuditActor = AuthenticatedEmployee | { system: true };

export interface AuditEntry {
  tenantId?: string | null;
  actor: AuditActor;
  action: string;
  entityType?: string;
  /** uuid column; global (cross-tenant) actions keep it null. */
  entityId?: string | null;
  details?: unknown;
  ip?: string;
}

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  /**
   * Fire-and-forget for admin mutations (the mutation is already committed;
   * a broken audit insert must not take the API down, but it is logged).
   * Ledger operations write audit rows inside their transaction instead.
   */
  record(entry: AuditEntry): void {
    const actorId = 'system' in entry.actor ? null : entry.actor.id;
    const actorType: 'employee' | 'system' =
      'system' in entry.actor ? 'system' : 'employee';
    void this.db
      .insert(auditLogs)
      .values({
        tenantId: entry.tenantId ?? null,
        actorType,
        actorId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        details: (entry.details ?? null) as Record<string, unknown> | null,
        ip: entry.ip,
      })
      .catch((error: unknown) => {
        this.logger.error(
          `audit write failed for ${entry.action}: ${error instanceof Error ? error.message : 'unknown'}`,
        );
      });
  }
}
