import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import type { AuthenticatedEmployee } from '../../auth/decorators/current-employee.decorator.js';
import { assertTenantAccess } from '../../common/tenant-scope.js';
import { DB, type Db } from '../../database/database.module.js';
import {
  accounts,
  auditLogs,
  members,
  systemSettings,
  tenants,
} from '../../database/schema.js';
import { enqueueCounterpartySync } from '../../imports/moysklad-counterparty-sync.service.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import { nextCardNumber } from '../../members/card-number.js';

export interface TeycaRemediationOperation {
  tenantId: string;
  operationId: string;
  idempotencyKey: string;
  inputHash: string;
  userId: string;
  phone: string;
  acceptedBonus: number;
  memberId: string | null;
  createMember: boolean;
  expectedBalance: number;
  targetBalance: number;
  delta: number;
  expectedExternalRefs: Record<string, unknown>;
  mirrorAfter: Record<string, number>;
}

export interface TeycaRemediationResult {
  operationId: string;
  userId: string;
  memberId: string;
  accountId: string;
  delta: number;
  idempotencyKey: string;
  eventKey: string | null;
  status: 'applied' | 'noop';
  replayed: boolean;
}

type OperationRecord = {
  version: 1;
  status: 'processing' | 'completed';
  requestHash: string;
  operation: TeycaRemediationOperation;
  result: TeycaRemediationResult | null;
};

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
}

function requestHash(operation: TeycaRemediationOperation): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(operation)))
    .digest('hex');
}

export function teycaRemediationOperationKey(operationId: string): string {
  return `teyca:remediationOperation:${operationId}`;
}

function mirrorOf(refs: Record<string, unknown>): Record<string, number> {
  if (
    refs.teycaBalances &&
    typeof refs.teycaBalances === 'object' &&
    !Array.isArray(refs.teycaBalances)
  ) {
    return { ...(refs.teycaBalances as Record<string, number>) };
  }
  if (
    typeof refs.teycaUserId === 'string' &&
    typeof refs.teycaBalance === 'number'
  ) {
    return { [refs.teycaUserId]: refs.teycaBalance };
  }
  return {};
}

@Injectable()
export class TeycaRemediationService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async getForActor(
    operationId: string,
    actor: AuthenticatedEmployee,
  ): Promise<TeycaRemediationResult> {
    const [row] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, teycaRemediationOperationKey(operationId)))
      .limit(1);
    if (!row) throw new NotFoundException('Remediation operation not found');
    const record = row.value as OperationRecord;
    assertTenantAccess(actor, record.operation.tenantId);
    return this.replay(record, requestHash(record.operation));
  }

  async execute(
    operation: TeycaRemediationOperation,
  ): Promise<TeycaRemediationResult> {
    this.validateOperation(operation);
    const hash = requestHash(operation);
    const key = teycaRemediationOperationKey(operation.operationId);
    const [existing] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, key))
      .limit(1);
    if (existing) return this.replay(existing.value as OperationRecord, hash);

    return this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(systemSettings)
        .values({
          key,
          value: {
            version: 1,
            status: 'processing',
            requestHash: hash,
            operation,
            result: null,
          } satisfies OperationRecord,
          description: 'Идемпотентная операция reviewed remediation Тейки',
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) {
        const [concurrent] = await tx
          .select({ value: systemSettings.value })
          .from(systemSettings)
          .where(eq(systemSettings.key, key))
          .limit(1);
        if (!concurrent) {
          throw new ConflictException(
            'Remediation operation could not be read',
          );
        }
        return this.replay(concurrent.value as OperationRecord, hash);
      }

      // The original operation/delta/key/balanceBefore is durably part of the
      // same transaction before entering the public LedgerService operation.
      const tenant = await this.mustProhookTenant(tx, operation.tenantId);
      const target = await this.resolveAndLockTarget(tx, tenant.id, operation);
      this.assertPreconditions(operation, target.member, target.account);
      await this.assertOwnership(
        tx,
        tenant.id,
        target.member.id,
        operation.userId,
      );

      const mirrorBefore = mirrorOf(target.member.externalRefs);
      const mirrorChanged =
        Object.hasOwn(target.member.externalRefs, 'teycaBalance') ||
        mirrorBefore[operation.userId] !== operation.acceptedBonus;
      const eventKey = `teyca.exception_remediated:${operation.operationId}`;
      let result: TeycaRemediationResult;

      if (operation.delta === 0 && !mirrorChanged) {
        result = {
          operationId: operation.operationId,
          userId: operation.userId,
          memberId: target.member.id,
          accountId: target.account.id,
          delta: 0,
          idempotencyKey: operation.idempotencyKey,
          eventKey: null,
          status: 'noop',
          replayed: false,
        };
      } else {
        if (operation.delta !== 0) {
          // LedgerService starts a nested Drizzle transaction on the SAME tx,
          // therefore PostgreSQL uses a savepoint and outer rollback also
          // rolls back its ledger, account, lots, outbox and ledger audit.
          await new LedgerService(tx as unknown as Db).syncAdjustment({
            tenantId: tenant.id,
            accountId: target.account.id,
            points: operation.delta,
            reason: `Reviewed remediation Тейки ${operation.userId} (${operation.operationId})`,
            idempotencyKey: operation.idempotencyKey,
          });
        }
        const [balance] = await tx
          .select({ balancePoints: accounts.balancePoints })
          .from(accounts)
          .where(eq(accounts.id, target.account.id))
          .limit(1);
        if (balance?.balancePoints !== operation.targetBalance) {
          throw new ConflictException(
            `Remediation balance precondition failed: expected ${operation.targetBalance} after correction`,
          );
        }

        const updated = await tx
          .update(members)
          .set({
            externalRefs: sql`jsonb_set(
              ${members.externalRefs} - 'teycaBalance',
              array['teycaBalances', ${operation.userId}]::text[],
              to_jsonb(${operation.acceptedBonus}::int),
              true
            )`,
          })
          .where(
            and(
              eq(members.id, target.member.id),
              eq(members.tenantId, tenant.id),
              eq(members.phone, operation.phone),
              sql`${members.externalRefs} = ${JSON.stringify(operation.expectedExternalRefs)}::jsonb`,
            ),
          )
          .returning({ id: members.id });
        if (updated.length !== 1) {
          throw new ConflictException(
            `Remediation mirror precondition failed for ${operation.userId}`,
          );
        }

        await tx.insert(auditLogs).values({
          tenantId: tenant.id,
          actorType: 'system',
          actorId: null,
          action: 'teyca.exception_remediated',
          entityType: 'member',
          entityId: target.member.id,
          eventKey,
          details: {
            operationId: operation.operationId,
            dryRunInputHash: operation.inputHash,
            userId: operation.userId,
            phone: operation.phone,
            acceptedBonus: operation.acceptedBonus,
            balanceBefore: operation.expectedBalance,
            balanceAfter: operation.targetBalance,
            delta: operation.delta,
            mirrorBefore,
            mirrorAfter: operation.mirrorAfter,
            ledgerIdempotencyKey: operation.idempotencyKey,
          },
        });
        result = {
          operationId: operation.operationId,
          userId: operation.userId,
          memberId: target.member.id,
          accountId: target.account.id,
          delta: operation.delta,
          idempotencyKey: operation.idempotencyKey,
          eventKey,
          status: 'applied',
          replayed: false,
        };
      }

      const completed: OperationRecord = {
        version: 1,
        status: 'completed',
        requestHash: hash,
        operation,
        result,
      };
      await tx
        .update(systemSettings)
        .set({ value: completed, updatedAt: new Date() })
        .where(eq(systemSettings.key, key));
      return result;
    });
  }

  private replay(
    record: OperationRecord,
    hash: string,
  ): TeycaRemediationResult {
    if (record.requestHash !== hash) {
      throw new ConflictException(
        'Remediation operationId was reused with a different payload',
      );
    }
    if (record.status !== 'completed' || !record.result) {
      throw new ConflictException('Remediation operation is not completed');
    }
    return { ...record.result, replayed: true };
  }

  private validateOperation(operation: TeycaRemediationOperation): void {
    if (
      !Number.isInteger(operation.expectedBalance) ||
      operation.expectedBalance < 0 ||
      !Number.isInteger(operation.targetBalance) ||
      operation.targetBalance < 0 ||
      !Number.isInteger(operation.delta) ||
      operation.expectedBalance + operation.delta !== operation.targetBalance
    ) {
      throw new ConflictException('Invalid remediation balance operation');
    }
    const mirrorValues = Object.values(operation.mirrorAfter);
    if (
      mirrorValues.some((bonus) => !Number.isInteger(bonus) || bonus < 0) ||
      mirrorValues.reduce((sum, bonus) => sum + bonus, 0) !==
        operation.targetBalance
    ) {
      throw new ConflictException(
        'Reviewed mirror does not match target balance',
      );
    }
  }

  private async mustProhookTenant(
    tx: Tx,
    tenantId: string,
  ): Promise<{ id: string; slug: string }> {
    const [tenant] = await tx
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (!tenant || tenant.slug !== 'prohook') {
      throw new NotFoundException('ProHook remediation tenant not found');
    }
    return tenant;
  }

  private async resolveAndLockTarget(
    tx: Tx,
    tenantId: string,
    operation: TeycaRemediationOperation,
  ): Promise<{
    member: {
      id: string;
      /** Null for anonymized members (ADR 0025); remediation never targets one. */
      phone: string | null;
      status: string;
      externalRefs: Record<string, unknown>;
    };
    account: { id: string; balancePoints: number; status: string };
  }> {
    let [member] = operation.createMember
      ? await tx
          .select({
            id: members.id,
            phone: members.phone,
            status: members.status,
            externalRefs: members.externalRefs,
          })
          .from(members)
          .where(
            and(
              eq(members.tenantId, tenantId),
              eq(members.phone, operation.phone),
            ),
          )
          .limit(1)
      : await tx
          .select({
            id: members.id,
            phone: members.phone,
            status: members.status,
            externalRefs: members.externalRefs,
          })
          .from(members)
          .where(
            and(
              eq(members.tenantId, tenantId),
              eq(members.id, operation.memberId ?? ''),
              eq(members.phone, operation.phone),
            ),
          )
          .limit(1);

    if (!member && operation.createMember) {
      const cardNumber = await nextCardNumber(tx, tenantId);
      const [created] = await tx
        .insert(members)
        .values({
          tenantId,
          phone: operation.phone,
          cardNumber,
          source: 'import_teyca',
          externalRefs: {
            teycaUserId: operation.userId,
            teycaBalances: {},
          },
        })
        .returning({
          id: members.id,
          phone: members.phone,
          status: members.status,
          externalRefs: members.externalRefs,
        });
      member = created;
    }
    if (!member) {
      throw new ConflictException('Reviewed remediation member was not found');
    }

    let [account] = await tx
      .select({
        id: accounts.id,
        balancePoints: accounts.balancePoints,
        status: accounts.status,
      })
      .from(accounts)
      .where(eq(accounts.memberId, member.id))
      .limit(1);
    if (!account) {
      await tx
        .insert(accounts)
        .values({ tenantId, memberId: member.id })
        .onConflictDoNothing();
    }
    [account] = await tx
      .select({
        id: accounts.id,
        balancePoints: accounts.balancePoints,
        status: accounts.status,
      })
      .from(accounts)
      .where(
        and(eq(accounts.memberId, member.id), eq(accounts.tenantId, tenantId)),
      )
      .limit(1)
      .for('update');
    if (!account) throw new ConflictException('Reviewed account was not found');

    // A newly created member gets its MoySklad outbox atomically as well.
    if (operation.createMember) {
      const [identity] = await tx
        .select({ source: members.source })
        .from(members)
        .where(eq(members.id, member.id))
        .limit(1);
      if (identity?.source === 'import_teyca' && operation.memberId === null) {
        const [existingOutbox] = (await tx.execute(sql`
          select id from outbox_events
          where event_type = 'member.sync_moysklad'
            and payload->>'memberId' = ${member.id}
          limit 1
        `)) as unknown as { id: string }[];
        if (!existingOutbox)
          await enqueueCounterpartySync(tx, member.id, tenantId);
      }
    }
    return {
      member: {
        ...member,
        externalRefs: member.externalRefs as Record<string, unknown>,
      },
      account,
    };
  }

  private assertPreconditions(
    operation: TeycaRemediationOperation,
    member: {
      phone: string | null;
      status: string;
      externalRefs: Record<string, unknown>;
    },
    account: { balancePoints: number; status: string },
  ): void {
    if (member.status !== 'active' || account.status !== 'active') {
      throw new ConflictException('Reviewed member or account is blocked');
    }
    if (account.balancePoints !== operation.expectedBalance) {
      throw new ConflictException(
        `Remediation expected balance ${operation.expectedBalance}, actual ${account.balancePoints}`,
      );
    }
    if (
      JSON.stringify(canonical(member.externalRefs)) !==
      JSON.stringify(canonical(operation.expectedExternalRefs))
    ) {
      throw new ConflictException('Remediation mirror precondition changed');
    }
    const expectedMirror = mirrorOf(operation.expectedExternalRefs);
    expectedMirror[operation.userId] = operation.acceptedBonus;
    if (
      JSON.stringify(canonical(expectedMirror)) !==
      JSON.stringify(canonical(operation.mirrorAfter))
    ) {
      throw new ConflictException('Reviewed mirror operation is not current');
    }
  }

  private async assertOwnership(
    tx: Tx,
    tenantId: string,
    memberId: string,
    userId: string,
  ): Promise<void> {
    const owners = await tx
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenantId),
          ne(members.id, memberId),
          or(
            sql`${members.externalRefs}->'teycaBalances' ? ${userId}`,
            and(
              sql`${members.externalRefs} ? 'teycaBalance'`,
              sql`${members.externalRefs}->>'teycaUserId' = ${userId}`,
            ),
          ),
        ),
      );
    if (owners.length > 0) {
      throw new ConflictException(`Teyca card ${userId} has another owner`);
    }
  }
}
