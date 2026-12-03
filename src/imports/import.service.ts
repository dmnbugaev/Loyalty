import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { normalizePhone } from "../common/phone.js";
import { isUniqueViolation } from "../common/pg-errors.js";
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

/**
 * Migration importer (spec §16). Dry-run validates against the live data and
 * writes only the batch report; commit applies members + opening entries in
 * one transaction. Re-running a commit is safe: existing members are skipped
 * and opening entries are unique per account.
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
      errorSamples: [],
    };

    await this.db.transaction(async (tx) => {
      for (const [index, row] of input.rows.entries()) {
        stats.total += 1;
        stats.sourceBalanceSum += row.balance;
        let outcome: "imported" | "skipped" | "error" = "skipped";
        let message: string | null = null;
        let memberId: string | null = null;
        let openingEntryId: string | null = null;

        try {
          const phone = normalizePhone(row.phone);
          const [existing] = await tx
            .select({ memberId: members.id })
            .from(members)
            .where(and(eq(members.tenantId, input.tenantId), eq(members.phone, phone)))
            .limit(1);

          if (existing) {
            outcome = "skipped";
            message = "участник уже существует";
            memberId = existing.memberId;
          } else if (input.dryRun) {
            outcome = "imported";
            message = row.balance > 0 ? `будет создан с балансом ${row.balance}` : "будет создан";
            stats.imported += 1;
            stats.openingPoints += row.balance;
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
                idempotencyKey: `import:${batch.id}:${phone}`,
                sourceFile: input.fileName,
              });
              openingEntryId = opening.entryId;
            }
            outcome = "imported";
            stats.imported += 1;
            stats.openingPoints += row.balance;
          }
        } catch (error) {
          if (isUniqueViolation(error)) {
            outcome = "skipped";
            message = "участник уже существует (параллельный импорт)";
            stats.skipped += 1;
          } else {
            outcome = "error";
            message = error instanceof Error ? error.message : "неизвестная ошибка";
            stats.errors += 1;
            if (stats.errorSamples.length < 20) {
              stats.errorSamples.push(`строка ${index + 2}: ${message}`);
            }
          }
        }

        if (outcome === "skipped") stats.skipped += 1;

        await tx.insert(importedRecords).values({
          batchId: batch.id,
          rowIndex: index,
          raw: row.raw,
          outcome,
          message,
          memberId,
          openingEntryId,
        });
      }
    });

    await this.db
      .update(importBatches)
      .set({ status: "completed", stats, completedAt: new Date() })
      .where(eq(importBatches.id, batch.id));

    return { batchId: batch.id, source: input.source, dryRun: input.dryRun, stats };
  }

  /**
   * Registers a single MoySklad counterparty as a member (webhook path,
   * ADR 0008). No opening entry: Loya is the source of truth for points;
   * MoySklad balances are only migrated in batches. Idempotent per phone
   * and per msCounterpartyId.
   */
  async importOneCounterparty(
    tenantId: string,
    row: ImportRow,
  ): Promise<{ outcome: "imported" | "skipped"; memberId: string | null }> {
    return this.db.transaction(async (tx) => {
      const phone = normalizePhone(row.phone);
      const msId = row.externalRefs?.msCounterpartyId as string | undefined;

      const existing = await tx
        .select({ id: members.id, externalRefs: members.externalRefs })
        .from(members)
        .where(and(eq(members.tenantId, tenantId), eq(members.phone, phone)))
        .limit(1);
      if (existing.length > 0) {
        const found = existing[0];
        // ADR 0014 safety net: a member that predates its MoySklad
        // counterparty gets the link here, so its future sale documents
        // resolve to the member and accrue (never overwriting an existing
        // link).
        const refs = (found.externalRefs ?? {}) as Record<string, unknown>;
        if (msId && !refs.msCounterpartyId) {
          await tx
            .update(members)
            .set({
              // ::text — Postgres не выводит тип параметра внутри jsonb_build_object.
              externalRefs: sql`${members.externalRefs} || jsonb_build_object('msCounterpartyId', ${msId}::text)`,
              updatedAt: new Date(),
            })
            .where(eq(members.id, found.id));
        }
        return { outcome: "skipped", memberId: found.id };
      }

      const [byRef] = msId
        ? await tx
            .select({ id: members.id })
            .from(members)
            .where(
              and(
                eq(members.tenantId, tenantId),
                sql`${members.externalRefs}->>'msCounterpartyId' = ${msId}`,
              ),
            )
            .limit(1)
        : [];
      if (byRef) return { outcome: "skipped", memberId: byRef.id };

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
