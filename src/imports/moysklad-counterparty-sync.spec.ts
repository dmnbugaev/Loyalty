import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoyskladCounterpartySyncService } from "./moysklad-counterparty-sync.service.js";
import { MoyskladCounterpartyConflictError } from "./moysklad.client.js";
import { createFakeDb } from "../../test/fake-db.js";

const member = (over: Record<string, unknown>): Record<string, unknown> => ({
  id: randomUUID(),
  tenantId: "tenant-1",
  phone: "79001112233",
  source: "telegram",
  anonymizedAt: null,
  externalRefs: {},
  ...over,
});

const refsOf = (m: Record<string, unknown>): Record<string, unknown> =>
  (m.externalRefs ?? {}) as Record<string, unknown>;

function createSyncService() {
  const { db, state } = createFakeDb();
  const moysklad = {
    counterparties: vi.fn(),
    searchAllCounterpartiesByPhone: vi.fn(async () => [] as { id: string }[]),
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

  it("dry-run reports known owner conflicts without writing links", async () => {
    const { service, state, moysklad } = createSyncService();
    const free = member({ phone: "79001112233" });
    const blocked = member({ phone: "79998887766" });
    const owner = member({ phone: "79111111111", externalRefs: { msCounterpartyId: "ms-2" } });
    state.members.push(free, blocked, owner);
    moysklad.counterparties.mockImplementation(async function* () {
      yield { phone: "+7 900 111-22-33", msCounterpartyId: "ms-1" };
      yield { phone: "89998887766", msCounterpartyId: "ms-2" };
    });

    const report = await service.backfillLink(
      { id: "tenant-1", slug: "bunker" },
      { dryRun: true, limit: 0 },
    );

    expect(report.linked).toBe(1);
    expect(report.errors).toBe(1);
    expect(report.errorSamples[0]).toContain("ms-2");
    expect(report.remainingWithoutLink).toBe(1);
    expect(refsOf(free).msCounterpartyId).toBeUndefined();
    expect(refsOf(blocked).msCounterpartyId).toBeUndefined();
    expect(state.opLog.some((op) => op.startsWith("update:"))).toBe(false);
  });

  it("resolves duplicate phone matches: first free id becomes primary, the rest join aliases", async () => {
    const { service, state, moysklad } = createSyncService();
    const target = member({ phone: "79001112233" });
    state.members.push(target);
    moysklad.counterparties.mockImplementation(async function* () {
      yield { phone: "+7 900 111-22-33", msCounterpartyId: "ms-a" };
      yield { phone: "89001112233", msCounterpartyId: "ms-b" };
    });

    const report = await service.backfillLink(
      { id: "tenant-1", slug: "bunker" },
      { dryRun: false, limit: 10 },
    );

    expect(report.linked).toBe(1);
    expect(report.duplicatePhones).toBe(1);
    expect(report.dedupPrimary).toBe(1);
    expect(report.dedupAliases).toBe(1);
    expect(report.errors).toBe(0);
    expect(report.created).toBe(0);
    expect(report.remainingWithoutLink).toBe(0);
    const refs = refsOf(target);
    expect(refs.msCounterpartyId).toBe("ms-a");
    // The alias write is a jsonb_set update the fake db does not emulate;
    // the auto-link outcome accounting proves the alias pass happened.
    expect(report.dedupAliases).toBe(1);
    expect(moysklad.createCounterparty).not.toHaveBeenCalled();
  });

  it("reports a duplicate phone as unresolved when every match belongs to other members", async () => {
    const { service, state, moysklad } = createSyncService();
    const target = member({ phone: "79001112233" });
    const ownerA = member({ phone: "79990001112", externalRefs: { msCounterpartyId: "ms-a" } });
    const ownerB = member({ phone: "79990001113", externalRefs: { msCounterpartyId: "ms-b" } });
    state.members.push(target, ownerA, ownerB);
    moysklad.counterparties.mockImplementation(async function* () {
      yield { phone: "+7 900 111-22-33", msCounterpartyId: "ms-a" };
      yield { phone: "89001112233", msCounterpartyId: "ms-b" };
    });

    const report = await service.backfillLink(
      { id: "tenant-1", slug: "bunker" },
      { dryRun: false, limit: 10 },
    );

    expect(report.duplicatePhones).toBe(1);
    expect(report.dedupPrimary).toBe(0);
    expect(report.errors).toBe(1);
    expect(report.errorSamples[0]).toContain("ms-a");
    expect(report.errorSamples[0]).toContain("ms-b");
    expect(refsOf(target).msCounterpartyId).toBeUndefined();
    expect(moysklad.createCounterparty).not.toHaveBeenCalled();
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
  it("throws a retryable conflict when the found counterparty belongs to another member — the event must NOT close as sent", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "token";
    const { service, state, moysklad } = createSyncService();
    const target = member({ phone: "79001112233" });
    const owner = member({ phone: "79998887766", externalRefs: { msCounterpartyId: "ms-9" } });
    state.members.push(target, owner);
    moysklad.searchAllCounterpartiesByPhone.mockResolvedValue([{ id: "ms-9" }]);

    await expect(
      service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" }),
    ).rejects.toThrow(/ms-9/);

    // Conflict → the member stays unlinked, the owner is untouched.
    expect(refsOf(target).msCounterpartyId).toBeUndefined();
    expect(refsOf(owner).msCounterpartyId).toBe("ms-9");
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(true);
  });

  it("rejects duplicates from the ordinary search BEFORE any patch, create or link", async () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "token";
    const { service, state, moysklad } = createSyncService();
    const target = member({ phone: "79001112233" });
    state.members.push(target);
    moysklad.searchAllCounterpartiesByPhone.mockResolvedValue([
      { id: "ms-a" },
      { id: "ms-b" },
    ]);

    await expect(
      service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" }),
    ).rejects.toThrow(/duplicate|дубл/i);

    expect(moysklad.patchCounterparty).not.toHaveBeenCalled();
    expect(moysklad.createCounterparty).not.toHaveBeenCalled();
    expect(refsOf(target).msCounterpartyId).toBeUndefined();
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(false);
  });
});

describe("MoyskladCounterpartySyncService.syncMember — create 412 recovery", () => {
  const setup412 = () => {
    process.env.MOYSKLAD_TOKEN_BUNKER = "token";
    const ctx = createSyncService();
    const target = member({ phone: "79001112233" });
    ctx.state.members.push(target);
    // Pre-search missed the row (race), the create collides server-side.
    ctx.moysklad.createCounterparty.mockRejectedValue(
      new MoyskladCounterpartyConflictError("HTTP 412: phone already exists"),
    );
    return { ...ctx, target };
  };

  /** Pre-search finds nothing; the recovery re-search sees the given rows. */
  const raceSearch = (
    moysklad: ReturnType<typeof createSyncService>["moysklad"],
    recoveryRows: { id: string }[],
  ) => {
    moysklad.searchAllCounterpartiesByPhone
      .mockResolvedValueOnce([])
      .mockResolvedValue(recoveryRows);
  };

  it("links the unique match the normalized re-search finds (under the lock)", async () => {
    const { service, state, moysklad, target } = setup412();
    raceSearch(moysklad, [{ id: "ms-race" }]);

    await service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" });

    expect(refsOf(target).msCounterpartyId).toBe("ms-race");
    expect(state.opLog.some((op) => op.startsWith("lock:"))).toBe(true);
  });

  it("fails explicitly when the re-search finds duplicates — no arbitrary pick", async () => {
    const { service, moysklad, target } = setup412();
    raceSearch(moysklad, [{ id: "ms-a" }, { id: "ms-b" }]);

    await expect(
      service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" }),
    ).rejects.toThrow(/duplicate|дубл/i);

    expect(refsOf(target).msCounterpartyId).toBeUndefined();
  });

  it("rethrows the original 412 when the re-search finds nothing", async () => {
    const { service, target } = setup412();

    await expect(
      service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" }),
    ).rejects.toBeInstanceOf(MoyskladCounterpartyConflictError);

    expect(refsOf(target).msCounterpartyId).toBeUndefined();
  });

  it("throws a retryable conflict when the recovered row is owned by another member", async () => {
    const { service, state, moysklad, target } = setup412();
    const owner = member({ phone: "79998887766", externalRefs: { msCounterpartyId: "ms-race" } });
    state.members.push(owner);
    raceSearch(moysklad, [{ id: "ms-race" }]);

    await expect(
      service.syncMember({ memberId: target.id as string, tenantId: "tenant-1" }),
    ).rejects.toThrow(/ms-race/);

    expect(refsOf(target).msCounterpartyId).toBeUndefined();
    expect(refsOf(owner).msCounterpartyId).toBe("ms-race");
  });
});
