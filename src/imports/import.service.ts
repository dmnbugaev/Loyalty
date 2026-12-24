import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { normalizePhone } from "../common/phone.js";

import { nextCardNumber } from "../members/card-number.js";
import { DB, type Db } from "../database/database.module.js";
import {
  accounts,
  importBatches,
  importedRecords,
  ledgerEntries,
  members,
} from "../database/schema.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { uniqueViolationConstraint } from "../common/pg-errors.js";
import { lockMsCounterpartyTx } from "./ms-counterparty-link.js";
import type {
  BatchReport,
  BatchStats,
  ImportRow,
  ImportSource,
} from "./import.types.js";

export interface RunBatchInput {
  tenantId: string;
  source: ImportSource;
  fileName?: string;
  rows: ImportRow[];
  dryRun: boolean;
  createdBy: string;
}

/** Merges a duplicate-phone group into a single row (see aggregateImportRows). */
function mergeDuplicateGroup(group: ImportRow[]): ImportRow {
  const first = group[0];
  const errors = [
    ...new Set(group.map((r) => r.parseError).filter((e): e is string => Boolean(e))),
  ];
  const teycaIds = [
    ...new Set(
      group.map((r) => r.externalRefs?.teycaUserId).filter((v): v is string => Boolean(v)),
    ),
  ];
  const msIds = [
    ...new Set(
      group.map((r) => r.externalRefs?.msCounterpartyId).filter((v): v is string => Boolean(v)),
    ),
  ];
  // Several DISTINCT MoySklad counterparties on one phone must not collapse
  // into one member: merging would silently drop counterparty aliases, so the
  // group fails loudly for manual deduplication. A repeated identical id is
  // the same counterparty re-exported and merges safely.
  if (msIds.length > 1) {
    errors.push(
      `конфликт контрагентов MoySklad на одном телефоне (${msIds.join(", ")}) — требуется ручная дедупликация`,
    );
  }
  const externalRefs: ImportRow["externalRefs"] = {};
  if (teycaIds.length > 0) externalRefs.teycaUserId = teycaIds[0];
  if (teycaIds.length > 1) externalRefs.teycaUserIds = teycaIds;
  if (msIds.length === 1) externalRefs.msCounterpartyId = msIds[0];
  if (msIds.length > 1) externalRefs.msCounterpartyIds = msIds;
  const pick = (field: "firstName" | "lastName" | "middleName"): string | null =>
    group.map((r) => r[field]).find((v) => Boolean(v)) ?? null;
  return {
    phone: first.phone,
    // A group with any invalid row fails as a whole: importing only the valid
    // cards would silently truncate the client's true balance.
    balance: errors.length > 0 ? 0 : group.reduce((sum, r) => sum + r.balance, 0),
    parseError: errors.length > 0 ? errors.join("; ") : undefined,
    sourceRow: first.sourceRow,
    firstName: pick("firstName"),
    lastName: pick("lastName"),
    middleName: pick("middleName"),
    externalRefs: Object.keys(externalRefs).length > 0 ? externalRefs : undefined,
    raw: { mergedRows: group.length, rows: group.map((r) => r.raw) },
  };
}

/**
 * Aggregates duplicate rows (several Teyca cards on one person) by normalized
 * phone BEFORE import: balances are summed into a single opening entry, so no
 * points are skipped as "member already exists". External refs of all cards
 * and the raw source rows are preserved for audit. Rows with unnormalizable
 * phones never merge — each is reported as its own error.
 */
export function aggregateImportRows(rows: ImportRow[]): ImportRow[] {
  const groups = new Map<string, ImportRow[]>();
  const order: string[] = [];
  rows.forEach((row, position) => {
    let key: string;
    try {
      key = `phone:${normalizePhone(row.phone)}`;
    } catch {
      key = `unparsed:${position}`;
    }
    const group = groups.get(key);
    if (group) {
      group.push(row);
    } else {
      groups.set(key, [row]);
      order.push(key);
    }
  });
  return order.map((key) => {
    const group = groups.get(key) as ImportRow[];
    return group.length === 1 ? group[0] : mergeDuplicateGroup(group);
  });
}

/** Transaction handle type of the Drizzle database (what db.transaction passes). */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Deliberate per-row validation failure (bad phone, balance, ownership
 * conflict): recorded as an "error" outcome inside the row transaction —
 * thrown BEFORE any write, so the transaction stays clean. Anything else
 * propagates and rolls the whole row back (see run()).
 */
class RowValidationError extends Error {}

/**
 * Per-row stat contribution, accumulated LOCALLY inside the row transaction
 * and merged into the shared batch stats only after the transaction commits.
 * A rolled-back row therefore never inflates imported/openingPoints/errors,
 * and recordFailedRow stays the single place counting the failure.
 */
interface RowDelta {
  imported: number;
  skipped: number;
  errors: number;
  openingPoints: number;
  errorSample: string | null;
}

const emptyRowDelta = (): RowDelta => ({
  imported: 0,
  skipped: 0,
  errors: 0,
  openingPoints: 0,
  errorSample: null,
});

/**
 * Migration importer (spec §16). Dry-run validates against the live data and
 * writes only the batch report; commit applies members + opening entries.
 * Re-running a commit is safe: existing members are skipped and opening
 * entries are unique per account.
 *
 * Commit runs ONE SMALL TRANSACTION PER ROW: MoySklad rows link a
 * counterparty id under the shared advisory lock (ms-counterparty-link.ts),
 * and holding thousands of advisory locks in a single batch transaction
 * could exhaust the lock table. Dry-run keeps a single transaction — it
 * writes no members and needs no locks.
 */
@Injectable()
export class ImportService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
  ) {}

  async run(input: RunBatchInput): Promise<BatchReport> {
    const [batch] = await this.db
      .insert(importBatches)
      .values({
        tenantId: input.tenantId,
        source: input.source,
        fileName: input.fileName ?? null,
        dryRun: input.dryRun,
        status: "processing",
        createdBy: input.createdBy,
      })
      .returning();

    const stats: BatchStats = {
      total: 0,
      imported: 0,
      skipped: 0,
      errors: 0,
      openingPoints: 0,
      sourceBalanceSum: 0,
      mergedRows: 0,
      errorSamples: [],
    };

    // Duplicate cards of the same person are merged before the loop so their
    // balances sum into one opening entry instead of being skipped.
    const rows = aggregateImportRows(input.rows);
    stats.mergedRows = input.rows.length - rows.length;

    try {
      if (input.dryRun) {
        const deltas: RowDelta[] = [];
        await this.db.transaction(async (tx) => {
          for (const [index, row] of rows.entries()) {
            stats.total += 1;
            stats.sourceBalanceSum += row.balance;
            deltas.push(await this.processRow(tx, batch.id, input, row, index));
          }
        });
        // Merge only after the whole dry-run transaction committed.
        for (const delta of deltas) this.mergeRowDelta(stats, delta);
      } else {
        for (const [index, row] of rows.entries()) {
          // total/sourceBalanceSum are deterministic per row — count once.
          stats.total += 1;
          stats.sourceBalanceSum += row.balance;
          let delta: RowDelta;
          try {
            delta = await this.db.transaction((tx) =>
              this.processRow(tx, batch.id, input, row, index),
            );
          } catch (error) {
            // The row transaction rolled back completely: no delta is merged,
            // recordFailedRow alone records the single honest outcome.
            await this.recordFailedRow(batch.id, stats, row, index, error);
            continue;
          }
          // Merge only AFTER the row transaction committed successfully.
          this.mergeRowDelta(stats, delta);
        }
      }
    } catch (error) {
      // Even a catastrophic failure must not leave the batch "processing".
      const message = error instanceof Error ? error.message : "неизвестная ошибка";
      stats.errors += 1;
      if (stats.errorSamples.length < 20) {
        stats.errorSamples.push(`импорт прерван: ${message}`);
      }
      await this.db
        .update(importBatches)
        .set({ status: "failed", stats, completedAt: new Date() })
        .where(eq(importBatches.id, batch.id));
      throw error;
    }

    await this.db
      .update(importBatches)
      .set({ status: "completed", stats, completedAt: new Date() })
      .where(eq(importBatches.id, batch.id));

    return { batchId: batch.id, source: input.source, dryRun: input.dryRun, stats };
  }

  /** Merges a committed row's stat contribution into the shared batch stats. */
  private mergeRowDelta(stats: BatchStats, delta: RowDelta): void {
    stats.imported += delta.imported;
    stats.skipped += delta.skipped;
    stats.errors += delta.errors;
    stats.openingPoints += delta.openingPoints;
    if (delta.errorSample !== null && stats.errorSamples.length < 20) {
      stats.errorSamples.push(delta.errorSample);
    }
  }

  /**
   * Records the outcome of a row whose transaction rolled back (unique
   * violation, connection loss, …): nothing from the failed attempt
   * persists, and the row gets exactly one honest outcome in a fresh
   * transaction. A phone-constraint 23505 means a parallel import created
   * the member — "skipped"; any other failure is a retryable "error".
   */
  private async recordFailedRow(
    batchId: string,
    stats: BatchStats,
    row: ImportRow,
    index: number,
    error: unknown,
  ): Promise<void> {
    // stats.total/sourceBalanceSum were already counted at processRow start.
    const detail = error instanceof Error ? error.message : "неизвестная ошибка";
    const constraint = uniqueViolationConstraint(error);
    let outcome: "skipped" | "error";
    let message: string;
    if (constraint === "members_tenant_phone_key") {
      outcome = "skipped";
      message = "участник уже существует (параллельный импорт)";
      stats.skipped += 1;
    } else {
      outcome = "error";
      message = constraint
        ? `конфликт параллельной записи (${constraint}) — повторите импорт`
        : detail;
      stats.errors += 1;
      if (stats.errorSamples.length < 20) {
        stats.errorSamples.push(`строка ${row.sourceRow ?? index + 2}: ${message}`);
      }
    }
    await this.db.insert(importedRecords).values({
      batchId,
      rowIndex: index,
      raw: row.raw,
      outcome,
      message,
      memberId: null,
      openingEntryId: null,
    });
  }

  /**
   * Processes one aggregated row inside its transaction. MoySklad rows carry
   * a counterparty id and follow the same ownership protocol as the
   * single-counterparty intake: under the shared advisory lock a conflicting
   * owner becomes an explicit row error — never a second owner, a member or
   * an opening entry. Returns the row's stat contribution, to be merged
   * into the shared stats only if this transaction commits.
   */
  private async processRow(
    tx: Tx,
    batchId: string,
    input: RunBatchInput,
    row: ImportRow,
    index: number,
  ): Promise<RowDelta> {
    const delta = emptyRowDelta();
    let outcome: "imported" | "skipped" | "error" = "skipped";
    let message: string | null = null;
    let memberId: string | null = null;
    let openingEntryId: string | null = null;

    try {
      if (row.parseError) {
        throw new RowValidationError(row.parseError);
      }
      let phone: string;
      try {
        phone = normalizePhone(row.phone);
      } catch (error) {
        throw new RowValidationError(
          error instanceof Error ? error.message : "некорректный телефон",
        );
      }
      const msId = row.externalRefs?.msCounterpartyId;

      // MoySklad rows: the same ownership protocol as the single intake.
      // Commit serializes writers through the advisory lock; dry-run applies
      // the SAME read-only validation without locks, so the plan never
      // promises imports the commit would reject.
      if (msId) {
        if (!input.dryRun) {
          await lockMsCounterpartyTx(tx, input.tenantId, msId);
        }
        const [owner] = await tx
          .select({ id: members.id, phone: members.phone })
          .from(members)
          .where(
            and(
              eq(members.tenantId, input.tenantId),
              sql`${members.externalRefs}->>'msCounterpartyId' = ${msId}`,
            ),
          )
          .limit(1);
        if (owner) {
          if (owner.phone !== phone) {
            throw new RowValidationError(
              `контрагент MoySklad ${msId} уже привязан к другому участнику — требуется ручное разрешение`,
            );
          }
          outcome = "skipped";
          message = "участник уже существует";
          memberId = owner.id;
        }
      }

      if (memberId === null) {
        const [existing] = await tx
          .select({ memberId: members.id, externalRefs: members.externalRefs })
          .from(members)
          .where(and(eq(members.tenantId, input.tenantId), eq(members.phone, phone)))
          .limit(1);

        if (existing) {
          const linkedMsId = (
            (existing.externalRefs ?? {}) as Record<string, unknown>
          ).msCounterpartyId;
          if (msId && typeof linkedMsId === "string" && linkedMsId !== msId) {
            throw new RowValidationError(
              `телефон уже связан с другим контрагентом MoySklad (${linkedMsId}) — требуется ручное разрешение`,
            );
          }
          outcome = "skipped";
          message = "участник уже существует";
          memberId = existing.memberId;
        } else if (input.dryRun) {
          outcome = "imported";
          message = row.balance > 0 ? `будет создан с балансом ${row.balance}` : "будет создан";
          delta.imported = 1;
          delta.openingPoints = row.balance;
        } else {
          const cardNumber = await nextCardNumber(tx, input.tenantId);
          const [member] = await tx
            .insert(members)
            .values({
              tenantId: input.tenantId,
              phone,
              cardNumber,
              lastName: row.lastName ?? null,
              firstName: row.firstName ?? null,
              middleName: row.middleName ?? null,
              source: input.source === "teyca" ? "import_teyca" : "import_moysklad",
              externalRefs: (row.externalRefs ?? {}) as Record<string, unknown>,
            })
            .returning();
          const [account] = await tx
            .insert(accounts)
            .values({ memberId: member.id, tenantId: input.tenantId })
            .returning();
          memberId = member.id;

          if (row.balance > 0) {
            const opening = await this.ledger.importOpeningTx(tx, {
              tenantId: input.tenantId,
              accountId: account.id,
              points: row.balance,
              idempotencyKey: `import:${batchId}:${phone}`,
              sourceFile: input.fileName,
            });
            openingEntryId = opening.entryId;
          }
          outcome = "imported";
          delta.imported = 1;
          delta.openingPoints = row.balance;
        }
      }
    } catch (error) {
      if (!(error instanceof RowValidationError)) {
        // Mid-write failure (unique race, connection loss…): let the row
        // transaction roll back; run() records the honest outcome outside.
        throw error;
      }
      outcome = "error";
      message = error.message;
      delta.errors = 1;
      delta.errorSample = `строка ${row.sourceRow ?? index + 2}: ${message}`;
    }

    if (outcome === "skipped") delta.skipped = 1;

    await tx.insert(importedRecords).values({
      batchId,
      rowIndex: index,
      raw: row.raw,
      outcome,
      message,
      memberId,
      openingEntryId,
    });
    return delta;
  }

  /**
   * Registers a single MoySklad counterparty as a member (webhook path,
   * ADR 0008). No opening entry: Loya is the source of truth for points;
   * MoySklad balances are only migrated in batches. Idempotent per phone
   * and per msCounterpartyId.
   *
   * The msCounterpartyId is the stronger identity, so its ownership is
   * resolved BEFORE the phone match. If the id (or the phone's member) is
   * already linked to a different record, the outcome is "conflict" and
   * nothing is written — such cases need manual resolution; a link is never
   * overwritten or duplicated automatically.
   */
  async importOneCounterparty(
    tenantId: string,
    row: ImportRow,
  ): Promise<{ outcome: "imported" | "skipped" | "conflict"; memberId: string | null }> {
    return this.db.transaction(async (tx) => {
      const phone = normalizePhone(row.phone);
      const msId = row.externalRefs?.msCounterpartyId as string | undefined;

      // 1. Resolve msCounterpartyId ownership first — under the shared
      // advisory lock, so a parallel intake/push/backfill of the SAME
      // counterparty id (even with a different phone) serializes with us
      // and can never produce a second owner.
      if (msId) {
        await lockMsCounterpartyTx(tx, tenantId, msId);
        const [owner] = await tx
          .select({ id: members.id, phone: members.phone })
          .from(members)
          .where(
            and(
              eq(members.tenantId, tenantId),
              sql`${members.externalRefs}->>'msCounterpartyId' = ${msId}`,
            ),
          )
          .limit(1);
        if (owner) {
          // Same member — an idempotent replay; a different member owning
          // this counterparty id is a conflict for manual resolution.
          return owner.phone === phone
            ? { outcome: "skipped", memberId: owner.id }
            : { outcome: "conflict", memberId: owner.id };
        }
      }

      // 2. Phone match.
      const [found] = await tx
        .select({ id: members.id, externalRefs: members.externalRefs })
        .from(members)
        .where(and(eq(members.tenantId, tenantId), eq(members.phone, phone)))
        .limit(1);
      if (found) {
        const refs = (found.externalRefs ?? {}) as Record<string, unknown>;
        if (refs.msCounterpartyId) {
          // Already linked: fine when it is the same counterparty, or an
          // alias-resolved duplicate of the member (resolved manually and
          // recorded in msAliasCounterpartyIds) — otherwise a conflict for
          // manual resolution.
          const aliases = Array.isArray(refs.msAliasCounterpartyIds)
            ? (refs.msAliasCounterpartyIds as string[])
            : [];
          const sameCounterparty =
            refs.msCounterpartyId === msId ||
            msId === undefined ||
            (msId !== undefined && aliases.includes(msId));
          return sameCounterparty
            ? { outcome: "skipped", memberId: found.id }
            : { outcome: "conflict", memberId: found.id };
        }
        if (msId) {
          // ADR 0014 safety net: a member that predates its MoySklad
          // counterparty gets the link here, so its future sale documents
          // resolve to the member and accrue. The update is guarded by
          // msCounterpartyId-still-null, so a concurrent webhook linking
          // first can never be overwritten.
          const linked = await tx
            .update(members)
            .set({
              // ::text — Postgres не выводит тип параметра внутри jsonb_build_object.
              externalRefs: sql`${members.externalRefs} || jsonb_build_object('msCounterpartyId', ${msId}::text)`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(members.id, found.id),
                sql`${members.externalRefs}->>'msCounterpartyId' is null`,
              ),
            )
            .returning({ id: members.id });
          if (linked.length === 0) {
            // Lost the race: verify who owns the link now.
            const [after] = await tx
              .select({ externalRefs: members.externalRefs })
              .from(members)
              .where(eq(members.id, found.id))
              .limit(1);
            const currentMsId = (after?.externalRefs as Record<string, unknown> | null)
              ?.msCounterpartyId;
            return currentMsId === msId
              ? { outcome: "skipped", memberId: found.id }
              : { outcome: "conflict", memberId: found.id };
          }
        }
        return { outcome: "skipped", memberId: found.id };
      }

      const cardNumber = await nextCardNumber(tx, tenantId);
      const [member] = await tx
        .insert(members)
        .values({
          tenantId,
          phone,
          cardNumber,
          lastName: row.lastName ?? null,
          firstName: row.firstName ?? null,
          middleName: row.middleName ?? null,
          source: "import_moysklad",
          externalRefs: (row.externalRefs ?? {}) as Record<string, unknown>,
        })
        .returning();
      await tx
        .insert(accounts)
        .values({ memberId: member.id, tenantId })
        .onConflictDoNothing();
      return { outcome: "imported", memberId: member.id };
    });
  }

  async listBatches(tenantId: string | null): Promise<(typeof importBatches.$inferSelect)[]> {
    const rows = await this.db
      .select()
      .from(importBatches)
      .where(tenantId ? eq(importBatches.tenantId, tenantId) : undefined)
      .orderBy(desc(importBatches.createdAt))
      .limit(50);
    return rows;
  }

  async batchWithRecords(batchId: string, page: number, limit: number) {
    const [batch] = await this.db
      .select()
      .from(importBatches)
      .where(eq(importBatches.id, batchId))
      .limit(1);
    if (!batch) return null;
    const records = await this.db
      .select()
      .from(importedRecords)
      .where(eq(importedRecords.batchId, batchId))
      .orderBy(importedRecords.rowIndex)
      .limit(limit)
      .offset((page - 1) * limit);
    return { batch, records };
  }

  /** Post-commit reconciliation: opening entries vs recorded plan. */
  async reconciliationForBatch(batchId: string): Promise<{
    openingEntries: number;
    openingPointsSum: number;
  }> {
    const rows = await this.db
      .select({ entryId: importedRecords.openingEntryId })
      .from(importedRecords)
      .where(eq(importedRecords.batchId, batchId));
    const ids = rows.map((r) => r.entryId).filter((id): id is string => id !== null);
    if (ids.length === 0) return { openingEntries: 0, openingPointsSum: 0 };
    const entries = await this.db
      .select({ points: ledgerEntries.points })
      .from(ledgerEntries)
      .where(inArray(ledgerEntries.id, ids));
    return {
      openingEntries: entries.length,
      openingPointsSum: entries.reduce((sum, r) => sum + r.points, 0),
    };
  }
}
