import { describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { OutboxService } from "./outbox.service.js";
import { extract } from "../../test/fake-db.js";

const EVENT = "member.sync_moysklad";
const TENANT = "tenant-1";

interface FakeRow {
  id: string;
  payload: Record<string, unknown>;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  status: string;
}

function failedRow(over: Partial<FakeRow> = {}): FakeRow {
  return {
    id: crypto.randomUUID(),
    payload: { memberId: crypto.randomUUID(), tenantId: TENANT },
    attempts: 5,
    lastError: "HTTP 412",
    createdAt: new Date("2026-12-10T10:00:00Z"),
    status: "failed",
    ...over,
  };
}

/**
 * Chainable stand-in for the Drizzle handle. The select returns rows whose
 * status is 'failed' (eventType/tenant scoping is asserted via the captured
 * condition's params; real filtering is covered by the e2e). The update
 * applies ONLY to rows still 'failed' at write time and returns them — the
 * model of the atomic UPDATE … AND status='failed' RETURNING. The onWrite
 * hook simulates a concurrent worker committing between our read and write.
 */
function createOutboxDb(rows: FakeRow[]) {
  const state = { rows };
  const selectConditions: unknown[] = [];
  const updates: { value: Record<string, unknown>; condition: unknown }[] = [];
  let onWrite: null | (() => void) = null;
  const db = {
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          selectConditions.push(condition);
          return {
            orderBy: () => ({
              limit: async () => state.rows.filter((r) => r.status === "failed"),
            }),
          };
        },
      }),
    }),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          updates.push({ value, condition });
          return {
            returning: async () => {
              onWrite?.();
              const applied = state.rows.filter((r) => r.status === "failed");
              for (const row of applied) Object.assign(row, value);
              return applied;
            },
          };
        },
      }),
    }),
  };
  return {
    db,
    selectConditions,
    updates,
    /** Runs between the read and the write application (race injection). */
    setOnWrite: (hook: () => void) => {
      onWrite = hook;
    },
  };
}

function createService(rows: FakeRow[]) {
  const ctx = createOutboxDb(rows);
  const service = new OutboxService(ctx.db as never);
  return { service, ...ctx };
}

describe("OutboxService.retryFailed", () => {
  it("dry-run (default) lists the failed events without touching them", async () => {
    const rows = [failedRow(), failedRow()];
    const { service, updates, selectConditions } = createService(rows);
    service.registerHandler(EVENT, vi.fn());

    const report = await service.retryFailed(EVENT, { tenantId: TENANT });

    expect(report).toMatchObject({
      eventType: EVENT,
      tenantId: TENANT,
      dryRun: true,
      matched: 2,
      retried: 0,
    });
    expect(report.items).toHaveLength(2);
    expect(report.items[0]).toMatchObject({
      id: rows[0].id,
      memberId: rows[0].payload.memberId,
      attempts: 5,
      lastError: "HTTP 412",
    });
    expect(updates).toHaveLength(0);
    // Scoped query: event type, failed status and tenant all reach the WHERE.
    const params = extract(selectConditions[0]).params;
    expect(params).toContain(EVENT);
    expect(params).toContain("failed");
    expect(params).toContain(TENANT);
  });

  it("apply resets failed events to pending via ONE atomic update guarded by status='failed'", async () => {
    const rows = [failedRow()];
    const { service, updates } = createService(rows);
    service.registerHandler(EVENT, vi.fn());

    const report = await service.retryFailed(EVENT, {
      tenantId: TENANT,
      dryRun: false,
    });

    expect(report.dryRun).toBe(false);
    expect(report.matched).toBe(1);
    expect(report.retried).toBe(1);
    expect(report.items[0].id).toBe(rows[0].id);
    expect(updates).toHaveLength(1);
    expect(updates[0].value).toMatchObject({
      status: "pending",
      attempts: 0,
      lastError: null,
      sentAt: null,
    });
    // The atomic write: ids IN-list AND the status guard in one statement.
    const where = extract(updates[0].condition);
    expect(where.texts.join(" ").toLowerCase()).toContain(" in ");
    expect(where.params).toContain("failed");
    expect(rows[0].status).toBe("pending");
    expect(rows[0].attempts).toBe(0);
  });

  it("counts only rows actually reset when a concurrent worker delivers one between read and update", async () => {
    const rows = [failedRow(), failedRow()];
    const { service, setOnWrite } = createService(rows);
    service.registerHandler(EVENT, vi.fn());
    // Гонка: воркер успел доставить второе событие между нашим SELECT и UPDATE —
    // атомарный статус-гард не должен его сбросить.
    setOnWrite(() => {
      rows[1].status = "sent";
    });

    const report = await service.retryFailed(EVENT, {
      tenantId: TENANT,
      dryRun: false,
    });

    expect(report.matched).toBe(2);
    expect(report.retried).toBe(1);
    expect(report.items.map((item) => item.id)).toEqual([rows[0].id]);
    expect(rows[0].status).toBe("pending");
    expect(rows[1].status).toBe("sent");
  });

  it("refuses event types without a registered (idempotent) handler", async () => {
    const { service } = createService([]);
    await expect(
      service.retryFailed("otp.send", { tenantId: TENANT }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("reports an empty scope without writing", async () => {
    const { service, updates } = createService([]);
    service.registerHandler(EVENT, vi.fn());
    const report = await service.retryFailed(EVENT, {
      tenantId: TENANT,
      dryRun: false,
    });
    expect(report).toMatchObject({ matched: 0, retried: 0, items: [] });
    expect(updates).toHaveLength(0);
  });
});
