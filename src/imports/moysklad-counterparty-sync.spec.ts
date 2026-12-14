import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoyskladCounterpartySyncService } from "./moysklad-counterparty-sync.service.js";
import { createFakeDb } from "../../test/fake-db.js";

const member = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: randomUUID(),
  tenantId: "tenant-1",
  phone: "79001112233",
  source: "telegram",
  externalRefs: {},
  ...over,
});

const refsOf = (m: Record<string, unknown>): Record<string, unknown> =>
  (m.externalRefs ?? {}) as Record<string, unknown>;

function createSyncService() {
  const { db, state } = createFakeDb();
  const moysklad = {
    counterparties: vi.fn(),
    searchCounterpartyByPhone: vi.fn(),
    bonusProgramHref: vi.fn(async () => null),
    createCounterparty: vi.fn(),
    patchCounterparty: vi.fn(),
  };
  const outbox = { registerHandler: vi.fn() };
  const service = new MoyskladCounterpartySyncService(
    db as never,
    moysklad as never,
    outbox as never,
  );
  return { service, state, moysklad };
}

afterEach(() => {
  delete process.env.MOYSKLAD_TOKEN_BUNKER;
});

describe("MoyskladCounterpartySyncService.backfillLink", () => {
  it("links matched members under the lock and reports owner conflicts honestly", async () => {
    const { service, state, moysklad } = createSyncService();
    const free = member({ phone: "79001112233" });
    // This member matches counterparty ms-2 by phone, but ms-2 already
    // belongs to another member — a conflict, never an overwrite.
    const blocked = member({ phone: "79998887766" });
    const owner = member({ phone: "79111111111", externalRefs: { msCounterpartyId: "ms-2" } });
    state.members.push(free, blocked, owner);
    moysklad.counterparties.mockImplementation(async function* () {
      yield { phone: "+7 900 111-22-33", msCounterpartyId: "ms-1" };
      yield { phone: "89998887766", msCounterpartyId: "ms-2" };
    });

    const report = await service.backfillLink(
      { id: "tenant-1", slug: "bunker" },
      { dryRun: false, limit: 0 },
    );

    expect(report.linked).toBe(1); // only the free member
    expect(report.errors).toBe(1);
    expect(report.errorSamples[0]).toContain("ms-2");
    expect(report.remainingWithoutLink).toBe(1);
    expect(refsOf(free).msCounterpartyId).toBe("ms-1");
    expect(refsOf(blocked).msCounterpartyId).toBeUndefined();
    expect(refsOf(owner).msCounterpartyId).toBe("ms-2");
    // Every link write took the advisory lock first.
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(true);
  });

  it("phase 2 does not count a created counterparty whose final link conflicts", async () => {
    const { service, state, moysklad } = createSyncService();
    const pendingMember = member({ phone: "79001112233" });
    // Between createCounterparty and the link, this counterparty id ended up
    // owned by another member — the link must conflict, not be counted.
    const owner = member({ phone: "79998887766", externalRefs: { msCounterpartyId: "ms-new" } });
    state.members.push(pendingMember, owner);
    moysklad.counterparties.mockImplementation(async function* () {
      // no existing counterparties — phase 2 path
    });
    moysklad.createCounterparty.mockResolvedValue({ id: "ms-new" });

    const report = await service.backfillLink(
      { id: "tenant-1", slug: "bunker" },
      { dryRun: false, limit: 10 },
    );

    expect(report.created).toBe(0);
    expect(report.errors).toBe(1);
    expect(report.errorSamples[0]).toContain("ms-new");
    expect(report.remainingWithoutLink).toBe(1);
    expect(refsOf(pendingMember).msCounterpartyId).toBeUndefined();
    expect(refsOf(owner).msCounterpartyId).toBe("ms-new");
  });
});

describe("MoyskladCounterpartySyncService.syncMember", () => {
  it("does not link when the found counterparty already belongs to another member", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "token";
    const { service, state, moysklad } = createSyncService();
    const target = member({ phone: "79001112233" });
    const owner = member({ phone: "79998887766", externalRefs: { msCounterpartyId: "ms-9" } });
    state.members.push(target, owner);
    moysklad.searchCounterpartyByPhone.mockResolvedValue({ id: "ms-9" });

    await service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" });

    // Conflict → the member stays unlinked, the owner is untouched.
    expect(refsOf(target).msCounterpartyId).toBeUndefined();
    expect(refsOf(owner).msCounterpartyId).toBe("ms-9");
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(true);
  });
});
