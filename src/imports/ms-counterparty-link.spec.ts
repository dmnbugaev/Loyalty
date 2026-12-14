import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { linkMsCounterpartyTx } from "./ms-counterparty-link.js";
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

describe("linkMsCounterpartyTx", () => {
  it("links a free member under the advisory lock, lock before owner check", async () => {
    const { db, state } = createFakeDb();
    const target = member({});
    state.members.push(target);

    const outcome = await db.transaction((tx: unknown) =>
      linkMsCounterpartyTx(tx as never, "tenant-1", target.id as string, "ms-1"),
    );

    expect(outcome).toBe("linked");
    expect(refsOf(state.members[0]).msCounterpartyId).toBe("ms-1");
    const lockIndex = state.opLog.findIndex((op) => op.startsWith("lock:"));
    const ownerIndex = state.opLog.findIndex((op) => op === "select:msid-owner");
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(ownerIndex).toBeGreaterThan(lockIndex);
  });

  it("is idempotent when the same member already owns the id", async () => {
    const { db, state } = createFakeDb();
    const target = member({ externalRefs: { msCounterpartyId: "ms-1" } });
    state.members.push(target);

    const outcome = await db.transaction((tx: unknown) =>
      linkMsCounterpartyTx(tx as never, "tenant-1", target.id as string, "ms-1"),
    );

    expect(outcome).toBe("already_linked");
    expect(refsOf(state.members[0]).msCounterpartyId).toBe("ms-1");
  });

  it("conflicts when another member owns the id and never overwrites", async () => {
    const { db, state } = createFakeDb();
    const owner = member({ phone: "79998887766", externalRefs: { msCounterpartyId: "ms-1" } });
    const target = member({});
    state.members.push(owner, target);

    const outcome = await db.transaction((tx: unknown) =>
      linkMsCounterpartyTx(tx as never, "tenant-1", target.id as string, "ms-1"),
    );

    expect(outcome).toBe("conflict");
    expect(refsOf(state.members[0]).msCounterpartyId).toBe("ms-1");
    expect(refsOf(state.members[1]).msCounterpartyId).toBeUndefined();
  });

  it("serializes concurrent linkers of the same counterparty id", async () => {
    const { db, state } = createFakeDb();
    const a = member({ phone: "79001112233" });
    const b = member({ phone: "79998887766" });
    state.members.push(a, b);

    const [ra, rb] = await Promise.all([
      db.transaction((tx: unknown) =>
        linkMsCounterpartyTx(tx as never, "tenant-1", a.id as string, "ms-1"),
      ),
      db.transaction((tx: unknown) =>
        linkMsCounterpartyTx(tx as never, "tenant-1", b.id as string, "ms-1"),
      ),
    ]);

    const outcomes = [ra, rb] as string[];
    expect(outcomes.sort((x, y) => x.localeCompare(y))).toEqual(["conflict", "linked"]);
    const owners = state.members.filter((m) => refsOf(m).msCounterpartyId === "ms-1");
    expect(owners).toHaveLength(1);
  });
});
