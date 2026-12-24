import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { aggregateImportRows, ImportService, type RunBatchInput } from "./import.service.js";
import { createFakeDb } from "../../test/fake-db.js";
import type { ImportRow, ImportSource } from "./import.types.js";

function createLedger() {
  return {
    importOpeningTx: vi.fn(async (_tx: unknown, _input: { points: number }) => ({
      entryId: randomUUID(),
      alreadyExisted: false,
    })),
  };
}

const row = (over: Partial<ImportRow>): ImportRow => ({
  phone: "79001112233",
  balance: 0,
  raw: {},
  ...over,
});

const batchInput = (rows: ImportRow[], source: ImportSource = "teyca"): RunBatchInput => ({
  tenantId: "tenant-1",
  source,
  fileName: source === "teyca" ? "teyca.xlsx" : undefined,
  rows,
  dryRun: false,
  createdBy: "admin-1",
});

describe("aggregateImportRows", () => {
  it("sums balances of duplicate cards for the same normalized phone", () => {
    const result = aggregateImportRows([
      row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { teycaUserId: "card-1" } }),
      row({ phone: "89001112233", balance: 50, externalRefs: { teycaUserId: "card-2" } }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].balance).toBe(150);
    expect(result[0].parseError).toBeUndefined();
    // External refs and raw audit of both source rows are preserved.
    expect(result[0].externalRefs?.teycaUserId).toBe("card-1");
    expect(result[0].externalRefs?.teycaUserIds).toEqual(["card-1", "card-2"]);
    const raw = result[0].raw as { mergedRows: number; rows: unknown[] };
    expect(raw.mergedRows).toBe(2);
    expect(raw.rows).toHaveLength(2);
  });

  it("fails the whole phone group when any duplicate row has a parse error", () => {
    const result = aggregateImportRows([
      row({ phone: "+7 900 111-22-33", balance: 100 }),
      row({ phone: "89001112233", balance: 0, parseError: "некорректный баланс «abc»" }),
    ]);
    expect(result).toHaveLength(1);
    // No partial balance may leak through.
    expect(result[0].parseError).toContain("баланс");
  });

  it("never merges rows whose phones cannot be normalized", () => {
    const result = aggregateImportRows([row({ phone: "мусор" }), row({ phone: "мусор" })]);
    expect(result).toHaveLength(2);
  });

  it("leaves unique phones untouched", () => {
    const rows = [row({ phone: "79001112233", balance: 5 }), row({ phone: "79005556677", balance: 7 })];
    const result = aggregateImportRows(rows);
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.balance)).toEqual([5, 7]);
  });

  it("flags a duplicate-phone group with distinct msCounterpartyIds for manual dedup", () => {
    const result = aggregateImportRows([
      row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { msCounterpartyId: "ms-1" } }),
      row({ phone: "89001112233", balance: 50, externalRefs: { msCounterpartyId: "ms-2" } }),
    ]);
    expect(result).toHaveLength(1);
    // Explicit group error: no alias is silently dropped, no balance imported.
    expect(result[0].parseError).toContain("MoySklad");
    expect(result[0].balance).toBe(0);
    expect(result[0].externalRefs?.msCounterpartyIds).toEqual(["ms-1", "ms-2"]);
  });

  it("merges duplicates that repeat the same msCounterpartyId", () => {
    const result = aggregateImportRows([
      row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { msCounterpartyId: "ms-1" } }),
      row({ phone: "89001112233", balance: 50, externalRefs: { msCounterpartyId: "ms-1" } }),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0].parseError).toBeUndefined();
    expect(result[0].balance).toBe(150);
    expect(result[0].externalRefs?.msCounterpartyId).toBe("ms-1");
  });
});

describe("ImportService.run", () => {
  it("creates one member and one opening entry per phone, summing duplicate cards", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);

    const report = await service.run(
      batchInput([
        row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { teycaUserId: "card-1" } }),
        row({ phone: "89001112233", balance: 50, externalRefs: { teycaUserId: "card-2" } }),
        row({ phone: "79005556677", balance: 10 }),
      ]),
    );

    expect(report.stats).toMatchObject({ total: 2, imported: 2, errors: 0, openingPoints: 160 });
    expect(report.stats.mergedRows).toBe(1);
    expect(state.members).toHaveLength(2);
    expect(ledger.importOpeningTx).toHaveBeenCalledTimes(2);
    const points = ledger.importOpeningTx.mock.calls
      .map((call) => (call[1] as { points: number }).points)
      .sort((a, b) => a - b);
    expect(points).toEqual([10, 150]);
  });

  it("re-running the same file does not create double opening entries", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    const rows = [
      row({ phone: "+7 900 111-22-33", balance: 100 }),
      row({ phone: "89001112233", balance: 50 }),
    ];

    await service.run(batchInput(rows));
    const rerun = await service.run(batchInput(rows));

    // Both duplicate rows aggregate into one client, which is now skipped.
    expect(rerun.stats).toMatchObject({ imported: 0, skipped: 1, openingPoints: 0 });
    expect(ledger.importOpeningTx).toHaveBeenCalledTimes(1); // one phone, one opening
    expect(state.members).toHaveLength(1);
  });

  it("rejects a batch row whose msCounterpartyId belongs to a different-phone member", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    state.members.push({
      id: randomUUID(),
      tenantId: "tenant-1",
      phone: "79998887766",
      externalRefs: { msCounterpartyId: "ms-1" },
    });

    const report = await service.run(
      batchInput(
        [row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { msCounterpartyId: "ms-1" } })],
        "moysklad",
      ),
    );

    // Explicit conflict: no second owner, no member, no opening entry.
    expect(report.stats.errors).toBe(1);
    expect(report.stats.imported).toBe(0);
    expect(report.stats.errorSamples[0]).toContain("ms-1");
    expect(state.members).toHaveLength(1);
    expect(ledger.importOpeningTx).not.toHaveBeenCalled();
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(true);
  });

  it("batch rerun with msCounterpartyId rows stays idempotent", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    const input = batchInput(
      [row({ phone: "79001112233", balance: 40, externalRefs: { msCounterpartyId: "ms-1" } })],
      "moysklad",
    );

    const first = await service.run(input);
    expect(first.stats).toMatchObject({ imported: 1, errors: 0, openingPoints: 40 });
    const second = await service.run(input);
    expect(second.stats).toMatchObject({ imported: 0, skipped: 1, openingPoints: 0 });
    expect(state.members).toHaveLength(1);
    expect(ledger.importOpeningTx).toHaveBeenCalledTimes(1);
  });

  it("serializes a batch row against a concurrent single-counterparty intake", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);

    const [report, single] = await Promise.all([
      service.run(
        batchInput(
          [
            row({
              phone: "+7 900 111-22-33",
              balance: 100,
              externalRefs: { msCounterpartyId: "ms-1" },
            }),
          ],
          "moysklad",
        ),
      ),
      service.importOneCounterparty("tenant-1", {
        phone: "79998887766",
        balance: 0,
        raw: {},
        externalRefs: { msCounterpartyId: "ms-1" },
      }),
    ]);

    // Exactly one writer created the member; the other reported the conflict.
    expect(state.members).toHaveLength(1);
    expect(report.stats.imported + (single.outcome === "imported" ? 1 : 0)).toBe(1);
    expect(report.stats.errors + (single.outcome === "conflict" ? 1 : 0)).toBe(1);
  });

  it("dry-run plans msCounterpartyId rows without writes or advisory locks", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);

    const report = await service.run({
      ...batchInput(
        [row({ phone: "79001112233", balance: 100, externalRefs: { msCounterpartyId: "ms-1" } })],
        "moysklad",
      ),
      dryRun: true,
    });

    expect(report.stats).toMatchObject({ imported: 1, openingPoints: 100 });
    expect(state.members).toHaveLength(0);
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(false);
  });

  it("rejects a batch row when the existing phone member is linked to a different counterparty", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    state.members.push({
      id: randomUUID(),
      tenantId: "tenant-1",
      phone: "79001112233",
      externalRefs: { msCounterpartyId: "ms-2" },
    });

    const report = await service.run(
      batchInput(
        [row({ phone: "79001112233", balance: 50, externalRefs: { msCounterpartyId: "ms-1" } })],
        "moysklad",
      ),
    );

    // Symmetric to the single intake: a conflict, not a silent skip.
    expect(report.stats.errors).toBe(1);
    expect(report.stats.imported).toBe(0);
    expect(report.stats.skipped).toBe(0);
    expect(report.stats.errorSamples[0]).toContain("ms-2");
    expect(ledger.importOpeningTx).not.toHaveBeenCalled();
    // The existing link is untouched.
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-2");
  });

  it("dry-run applies the same read-only msId validation it would enforce on commit", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    // Owner of ms-1 under a different phone.
    state.members.push({
      id: randomUUID(),
      tenantId: "tenant-1",
      phone: "79998887766",
      externalRefs: { msCounterpartyId: "ms-1" },
    });
    // Phone member already linked to another counterparty.
    state.members.push({
      id: randomUUID(),
      tenantId: "tenant-1",
      phone: "79001112233",
      externalRefs: { msCounterpartyId: "ms-2" },
    });

    const report = await service.run({
      ...batchInput(
        [
          // conflicts with the ms-1 owner (different phone)
          row({ phone: "+7 900 111-22-34", balance: 10, externalRefs: { msCounterpartyId: "ms-1" } }),
          // conflicts with the phone member's existing link
          row({ phone: "79001112233", balance: 20, externalRefs: { msCounterpartyId: "ms-3" } }),
          // clean row — still planned
          row({ phone: "79005556677", balance: 30, externalRefs: { msCounterpartyId: "ms-4" } }),
        ],
        "moysklad",
      ),
      dryRun: true,
    });

    expect(report.stats).toMatchObject({ total: 3, imported: 1, errors: 2, skipped: 0 });
    expect(state.members).toHaveLength(2); // nothing written
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(false);
  });

  it("a phone unique violation rolls the row back completely and counts it exactly once", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    // The phone check found nothing, but a parallel import won the insert race.
    state.failNextInsert = {
      label: "members",
      once: true,
      error: () =>
        Object.assign(new Error('duplicate key value violates unique constraint "members_tenant_phone_key"'), {
          code: "23505",
          constraint: "members_tenant_phone_key",
        }),
    };

    const report = await service.run(batchInput([row({ phone: "79001112233", balance: 100 })]));

    expect(report.stats).toMatchObject({ total: 1, imported: 0, skipped: 1, errors: 0 });
    // No partial writes from the failed attempt; exactly one honest record.
    expect(state.members).toHaveLength(0);
    expect(ledger.importOpeningTx).not.toHaveBeenCalled();
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ outcome: "skipped" });
    expect(state.batches[0].status).toBe("completed");
  });

  it("a card-number unique violation is a retryable error, not a false skip", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    // ADR 0010: concurrent card-number draws collide — no member was created.
    state.failNextInsert = {
      label: "members",
      once: true,
      error: () =>
        Object.assign(
          new Error('duplicate key value violates unique constraint "members_tenant_card_number_key"'),
          { code: "23505", constraint: "members_tenant_card_number_key" },
        ),
    };

    const report = await service.run(batchInput([row({ phone: "79001112233", balance: 100 })]));

    expect(report.stats).toMatchObject({ total: 1, imported: 0, skipped: 0, errors: 1 });
    expect(report.stats.errorSamples[0]).toContain("members_tenant_card_number_key");
    expect(state.members).toHaveLength(0);
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ outcome: "error" });
    expect(state.batches[0].status).toBe("completed");
  });

  it("a catastrophic row failure finalizes the batch as failed instead of hanging in processing", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    // Every imported_records write fails (e.g. the connection drops mid-batch).
    state.failNextInsert = {
      label: "importedRecords",
      once: false,
      error: () => new Error("connection terminated"),
    };

    await expect(service.run(batchInput([row({ phone: "79001112233", balance: 10 })]))).rejects.toThrow(
      "connection terminated",
    );

    expect(state.batches[0].status).toBe("failed");
  });

  it("does not count the planned import when the row transaction rolls back", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    // The FIRST imported_records write fails (rolls the whole row back,
    // including member/account/opening); the failure-outcome record written
    // in the second transaction succeeds.
    state.failNextInsert = {
      label: "importedRecords",
      once: true,
      error: () => new Error("connection reset"),
    };

    const report = await service.run(batchInput([row({ phone: "79001112233", balance: 100 })]));

    // The rolled-back attempt contributes NOTHING: no member, no opening
    // points, no imported count — only the single honest failure outcome.
    expect(report.stats).toMatchObject({
      total: 1,
      imported: 0,
      skipped: 0,
      errors: 1,
      openingPoints: 0,
    });
    expect(state.members).toHaveLength(0);
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ outcome: "error", message: "connection reset" });
    expect(state.batches[0].status).toBe("completed");
  });

  it("a validation-error row whose record insert fails counts the error exactly once", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);
    state.failNextInsert = {
      label: "importedRecords",
      once: true,
      error: () => new Error("connection reset"),
    };

    const report = await service.run(
      batchInput([row({ phone: "79001112233", balance: 0, parseError: "некорректный баланс «abc»" })]),
    );

    expect(report.stats).toMatchObject({ total: 1, imported: 0, skipped: 0, errors: 1 });
    expect(report.stats.errorSamples).toHaveLength(1);
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ outcome: "error" });
    expect(state.batches[0].status).toBe("completed");
  });

  it("counts invalid rows as errors and never imports a partial balance", async () => {
    const { db, state } = createFakeDb();
    const ledger = createLedger();
    const service = new ImportService(db as never, ledger as never);

    const report = await service.run(
      batchInput([
        row({ phone: "+7 900 111-22-33", balance: 100, externalRefs: { teycaUserId: "card-1" } }),
        row({
          phone: "89001112233",
          balance: 0,
          parseError: "некорректный баланс «abc»",
          externalRefs: { teycaUserId: "card-2" },
        }),
        row({ phone: "79005556677", balance: 10 }),
      ]),
    );

    expect(report.stats.errors).toBe(1);
    expect(report.stats.imported).toBe(1);
    expect(report.stats.errorSamples[0]).toContain("баланс");
    // The phone with the corrupt row is not imported at all (no partial 100).
    expect(state.members.map((m) => m.phone)).toEqual(["79005556677"]);
    expect(ledger.importOpeningTx).toHaveBeenCalledTimes(1);
    // The error is auditable in the batch records.
    expect(state.records.some((r) => r.outcome === "error")).toBe(true);
  });
});

describe("ImportService.importOneCounterparty", () => {
  const cpRow = (phone: string, msId: string): ImportRow => ({
    phone,
    balance: 0,
    raw: {},
    externalRefs: { msCounterpartyId: msId },
  });

  const memberWith = (over: Record<string, unknown>): Record<string, unknown> => ({
    id: randomUUID(),
    tenantId: "tenant-1",
    phone: "79001112233",
    externalRefs: {},
    ...over,
  });

  function createService() {
    const { db, state } = createFakeDb();
    const service = new ImportService(db as never, createLedger() as never);
    return { service, state };
  }

  it("rejects when the msCounterpartyId already belongs to another member", async () => {
    const { service, state } = createService();
    const owner = memberWith({ phone: "79009998877", externalRefs: { msCounterpartyId: "ms-1" } });
    state.members.push(owner);

    const result = await service.importOneCounterparty(
      "tenant-1",
      cpRow("+7 900 111-22-33", "ms-1"),
    );

    expect(result).toEqual({ outcome: "conflict", memberId: owner.id });
    // No duplicate member, no overwritten link.
    expect(state.members).toHaveLength(1);
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-1");
  });

  it("treats a replay of the same counterparty as skipped", async () => {
    const { service, state } = createService();
    const owner = memberWith({ externalRefs: { msCounterpartyId: "ms-1" } });
    state.members.push(owner);

    const result = await service.importOneCounterparty(
      "tenant-1",
      cpRow("+7 900 111-22-33", "ms-1"),
    );

    expect(result).toEqual({ outcome: "skipped", memberId: owner.id });
    expect(state.members).toHaveLength(1);
  });

  it("rejects when the phone's member is linked to a different counterparty", async () => {
    const { service, state } = createService();
    const owner = memberWith({ externalRefs: { msCounterpartyId: "ms-2" } });
    state.members.push(owner);

    const result = await service.importOneCounterparty("tenant-1", cpRow("79001112233", "ms-1"));

    expect(result).toEqual({ outcome: "conflict", memberId: owner.id });
    // The existing link is never overwritten.
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-2");
  });

  it("treats an alias-resolved duplicate counterparty as skipped, not a conflict", async () => {
    const { service, state } = createService();
    const owner = memberWith({
      externalRefs: {
        msCounterpartyId: "ms-2",
        msAliasCounterpartyIds: ["ms-1"],
      },
    });
    state.members.push(owner);

    const result = await service.importOneCounterparty("tenant-1", cpRow("79001112233", "ms-1"));

    expect(result).toEqual({ outcome: "skipped", memberId: owner.id });
    expect(state.members).toHaveLength(1);
  });

  it("links a member without msCounterpartyId via a guarded update", async () => {
    const { service, state } = createService();
    const owner = memberWith({});
    state.members.push(owner);

    const result = await service.importOneCounterparty("tenant-1", cpRow("79001112233", "ms-1"));

    expect(result).toEqual({ outcome: "skipped", memberId: owner.id });
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-1");
  });

  it("accepts a concurrent link of the same msCounterpartyId as skipped", async () => {
    const { service, state } = createService();
    const owner = memberWith({});
    state.members.push(owner);
    // A parallel webhook links the same counterparty just before our update.
    state.onMemberUpdate = (m) => {
      m.externalRefs = { msCounterpartyId: "ms-1" };
    };

    const result = await service.importOneCounterparty("tenant-1", cpRow("79001112233", "ms-1"));

    expect(result).toEqual({ outcome: "skipped", memberId: owner.id });
  });

  it("flags a concurrent link of a different msCounterpartyId as conflict", async () => {
    const { service, state } = createService();
    const owner = memberWith({});
    state.members.push(owner);
    // A parallel webhook linked ANOTHER counterparty first.
    state.onMemberUpdate = (m) => {
      m.externalRefs = { msCounterpartyId: "ms-9" };
    };

    const result = await service.importOneCounterparty("tenant-1", cpRow("79001112233", "ms-1"));

    expect(result).toEqual({ outcome: "conflict", memberId: owner.id });
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-9");
  });

  it("creates a member when neither the phone nor the msCounterpartyId are known", async () => {
    const { service, state } = createService();

    const result = await service.importOneCounterparty(
      "tenant-1",
      cpRow("+7 900 111-22-33", "ms-1"),
    );

    expect(result.outcome).toBe("imported");
    expect(state.members).toHaveLength(1);
    expect(state.accounts).toHaveLength(1);
  });

  it("serializes concurrent intakes of one msCounterpartyId with different phones", async () => {
    const { service, state } = createService();

    // Two webhooks for the SAME counterparty arrive together, but each saw a
    // different phone on it — the tenant+phone unique index cannot save us.
    const [first, second] = await Promise.all([
      service.importOneCounterparty("tenant-1", cpRow("+7 900 111-22-33", "ms-1")),
      service.importOneCounterparty("tenant-1", cpRow("79998887766", "ms-1")),
    ]);

    const outcomes = [first.outcome, second.outcome].sort((x, y) => x.localeCompare(y));
    expect(outcomes).toEqual(["conflict", "imported"]);
    // Exactly one member owns the counterparty — never a duplicate.
    expect(state.members).toHaveLength(1);
    expect((state.members[0].externalRefs as Record<string, unknown>).msCounterpartyId).toBe("ms-1");
    // The advisory lock is taken before any owner resolution.
    const lockIndex = state.opLog.findIndex((op) => op.startsWith("lock:"));
    const ownerIndex = state.opLog.findIndex((op) => op === "select:msid-owner");
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(ownerIndex).toBeGreaterThan(lockIndex);
  });
});
