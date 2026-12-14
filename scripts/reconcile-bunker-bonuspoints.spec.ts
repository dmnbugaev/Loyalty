import { describe, expect, it } from "vitest";
import {
  EXIT_ISSUES,
  adjustmentIdempotencyKey,
  buildCsv,
  buildReport,
  countApplyBlockers,
  countBlockingIssues,
  planApply,
  type MemberRow,
  type MsCounterpartyRow,
} from "./reconcile-bunker-bonuspoints.mjs";

const msRows: MsCounterpartyRow[] = [
  { id: "ms-1", name: "Ivan", phone: "79001", bonusPoints: 500 },
  { id: "ms-2", name: "Petr", phone: "79002", bonusPoints: 300 },
  { id: "ms-3", name: "Sidr", phone: "79003", bonusPoints: 700 },
  { id: "ms-lonely", name: "NoLink", phone: "79009", bonusPoints: 150 },
  { id: "ms-zero", name: "Zero", phone: "79010", bonusPoints: 0 },
];

function member(
  id: string,
  msId: string | null,
  balance: number,
  accountUpdatedAt: string | Date | null = "2026-12-14T09:00:00.000Z",
): MemberRow {
  return {
    member_id: id,
    phone: `79${id}`,
    first_name: `F${id}`,
    last_name: `L${id}`,
    ms_id: msId,
    balance_points: balance,
    account_updated_at: accountUpdatedAt,
  };
}

const members: MemberRow[] = [
  member("m-1", "ms-1", 500), // linked, in sync
  member("m-2", "ms-2", 100), // linked, delta +200
  member("m-3a", "ms-3", 700), // duplicate link …
  member("m-3b", "ms-3", 0), // … same msCounterpartyId
  member("m-4", null, 250), // unlinked, nonzero balance
  member("m-5", null, 0), // unlinked, zero balance — not an issue
];

describe("buildReport", () => {
  const report = buildReport({ msRows, members });

  it("links each member at most once and computes deltas", () => {
    expect(report.linked.map((row) => row.memberId).sort()).toEqual([
      "m-1",
      "m-2",
    ]);
    expect(report.mismatched).toHaveLength(1);
    expect(report.mismatched[0]).toMatchObject({
      memberId: "m-2",
      msBonus: 300,
      loyBalance: 100,
      delta: 200,
    });
  });

  it("detects duplicate msCounterpartyId links and excludes them from linked", () => {
    expect(report.duplicates).toHaveLength(1);
    expect(report.duplicates[0].msId).toBe("ms-3");
    expect(
      report.duplicates[0].members.map((row) => row.memberId).sort(),
    ).toEqual(["m-3a", "m-3b"]);
    expect(
      report.linked.some(
        (row) => row.memberId === "m-3a" || row.memberId === "m-3b",
      ),
    ).toBe(false);
  });

  it("counts unlinked members with a nonzero balance explicitly", () => {
    expect(report.loyaUnlinked.map((row) => row.memberId).sort()).toEqual([
      "m-4",
      "m-5",
    ]);
    expect(report.loyaUnlinkedNonzero.map((row) => row.memberId)).toEqual([
      "m-4",
    ]);
  });

  it("counts unlinked MS counterparties with nonzero bonusPoints", () => {
    expect(report.msUnlinked.map((row) => row.id)).toEqual(["ms-lonely"]);
  });

  it("marks members whose ms_id points at a missing counterparty", () => {
    const stale = buildReport({
      msRows,
      members: [member("m-9", "ms-gone", 40)],
    });
    expect(stale.linked).toHaveLength(0);
    expect(stale.loyaUnlinkedNonzero).toHaveLength(1);
    expect(stale.loyaUnlinkedNonzero[0].hasMsRef).toBe(true);
  });

  it("carries the account updated_at into linked rows for the snapshot key", () => {
    const at = "2026-12-14T12:30:00.000Z";
    const report = buildReport({
      msRows: [msRows[0]],
      members: [member("m-1", "ms-1", 500, at)],
    });
    expect(report.linked[0].accountUpdatedAt).toBe(at);
  });

  it("normalizes Date-typed account timestamps to ISO strings", () => {
    const date = new Date("2026-12-14T12:30:00.000Z");
    const report = buildReport({
      msRows: [msRows[0]],
      members: [member("m-1", "ms-1", 500, date)],
    });
    expect(report.linked[0].accountUpdatedAt).toBe(date.toISOString());
  });
});

describe("countBlockingIssues", () => {
  it("counts deltas, duplicated members and unlinked nonzero balances", () => {
    const report = buildReport({ msRows, members });
    // 1 delta + 2 duplicated members + 1 loya-unlinked nonzero + 1 ms-unlinked
    expect(countBlockingIssues(report)).toBe(5);
  });

  it("is zero for a clean snapshot", () => {
    const clean = buildReport({
      msRows: [msRows[0]],
      members: [member("m-1", "ms-1", 500), member("m-5", null, 0)],
    });
    expect(countBlockingIssues(clean)).toBe(0);
  });

  it("flags duplicates even without any balance delta", () => {
    const dupOnly = buildReport({
      msRows: [msRows[2]],
      members: [member("m-3a", "ms-3", 700), member("m-3b", "ms-3", 0)],
    });
    expect(dupOnly.mismatched).toHaveLength(0);
    expect(countBlockingIssues(dupOnly)).toBe(2);
  });
});

describe("EXIT_ISSUES", () => {
  it("is a non-zero exit code distinct from the generic error code", () => {
    expect(EXIT_ISSUES).toBeGreaterThan(1);
  });
});

describe("buildCsv", () => {
  it("makes every exclusion visible next to the deltas", () => {
    const csv = buildCsv(buildReport({ msRows, members }));
    const lines = csv.trim().split("\n");
    expect(lines[0]).toContain("section");
    const sections = lines.slice(1).map((line) => line.split(",")[0]);
    expect(sections).toContain('"mismatch"');
    expect(sections).toContain('"duplicate_link"');
    expect(sections).toContain('"unlinked_loya"');
    expect(sections).toContain('"unlinked_ms"');
    // Zero-balance unlinked members are noise — counted, but not row-listed.
    expect(csv).not.toContain("m-5");
    expect(csv).toContain("m-4");
    expect(csv).toContain("ms-lonely");
    expect(csv).toContain("m-3a");
    expect(csv).toContain("m-3b");
  });

  it("escapes quotes in free-text fields", () => {
    const csv = buildCsv(
      buildReport({
        msRows: [{ id: 'ms-"q"', name: 'A "B"', phone: "", bonusPoints: 5 }],
        members: [],
      }),
    );
    expect(csv).toContain('"A ""B"""');
  });
});

describe("adjustmentIdempotencyKey", () => {
  const snapshot = {
    memberId: "m-2",
    delta: 200,
    accountUpdatedAt: "2026-12-14T09:00:00.000Z",
  };

  it("is deterministic for the same source snapshot", () => {
    expect(adjustmentIdempotencyKey("bunker", snapshot)).toBe(
      adjustmentIdempotencyKey("bunker", snapshot),
    );
    expect(adjustmentIdempotencyKey("bunker", snapshot)).toMatch(
      /^reconcile-ms:bunker:m-2:200:[0-9a-f]{12}$/,
    );
  });

  it("differs when the balance returns to the same value after intermediate operations", () => {
    // Regression: delta is identical (+200 again) because points moved and
    // came back, but accounts.updated_at moved on — the key MUST differ,
    // otherwise the server replays the old entry and the new delta is lost.
    const afterChurn = adjustmentIdempotencyKey("bunker", {
      ...snapshot,
      accountUpdatedAt: "2026-12-14T15:45:00.000Z",
    });
    expect(afterChurn).not.toBe(adjustmentIdempotencyKey("bunker", snapshot));
  });

  it("changes with the delta and fits the API length limits (8..128)", () => {
    const a = adjustmentIdempotencyKey("bunker", snapshot);
    const b = adjustmentIdempotencyKey("bunker", {
      ...snapshot,
      delta: -150,
    });
    expect(a).not.toBe(b);
    for (const key of [a, b]) {
      expect(key.length).toBeGreaterThanOrEqual(8);
      expect(key.length).toBeLessThanOrEqual(128);
    }
  });

  it("uses the account timestamp, not only member fields", () => {
    const same = adjustmentIdempotencyKey("bunker", {
      memberId: "m-2",
      delta: 200,
      accountUpdatedAt: "",
    });
    expect(same).not.toBe(adjustmentIdempotencyKey("bunker", snapshot));
  });
});

describe("countApplyBlockers", () => {
  it("blocks apply for unresolved unlinked nonzero balances even without duplicates", () => {
    const report = buildReport({
      msRows: [msRows[0], msRows[3]],
      members: [member("m-1", "ms-1", 500), member("m-4", null, 250)],
    });
    expect(countApplyBlockers(report)).toBe(2);
  });

  it("allows apply when only linked mismatches remain", () => {
    const report = buildReport({
      msRows: [msRows[0], msRows[1]],
      members: [member("m-1", "ms-1", 500), member("m-2", "ms-2", 100)],
    });
    expect(countApplyBlockers(report)).toBe(0);
  });

  it("counts a delta beyond the API adjustment cap as a blocker", () => {
    const report = buildReport({
      msRows: [{ id: "ms-big", name: "Big", phone: "", bonusPoints: 2_000_000 }],
      members: [member("m-big", "ms-big", 0)],
    });
    expect(report.mismatched[0].delta).toBe(2_000_000);
    expect(countApplyBlockers(report)).toBe(1);
  });
});

describe("planApply", () => {
  it("aborts before any write when a delta exceeds the adjustment cap", () => {
    const report = buildReport({
      msRows: [
        { id: "ms-ok", name: "Ok", phone: "", bonusPoints: 300 },
        { id: "ms-big", name: "Big", phone: "", bonusPoints: 2_000_000 },
      ],
      members: [
        member("m-ok", "ms-ok", 100),
        member("m-big", "ms-big", 0),
      ],
    });
    const plan = planApply(report);
    // Even though one delta is fine, NOTHING may be written: the oversized
    // one would be silently skipped and the run would exit 0 otherwise.
    expect(plan.action).toBe("abort");
    if (plan.action === "abort") {
      expect(plan.reason).toContain("m-big");
      expect(plan.exitCode).toBe(EXIT_ISSUES);
    }
  });

  it("aborts on duplicate links", () => {
    const report = buildReport({
      msRows: [msRows[2]],
      members: [member("m-3a", "ms-3", 700), member("m-3b", "ms-3", 0)],
    });
    const plan = planApply(report);
    expect(plan.action).toBe("abort");
    if (plan.action === "abort") expect(plan.exitCode).toBe(EXIT_ISSUES);
  });

  it("aborts on unlinked nonzero balances", () => {
    const report = buildReport({
      msRows: [msRows[0]],
      members: [member("m-1", "ms-1", 500), member("m-4", null, 250)],
    });
    expect(planApply(report).action).toBe("abort");
  });

  it("applies when only in-cap linked mismatches remain", () => {
    const report = buildReport({
      msRows: [msRows[0], msRows[1]],
      members: [member("m-1", "ms-1", 500), member("m-2", "ms-2", 100)],
    });
    expect(planApply(report).action).toBe("apply");
  });

  it("is a noop when nothing mismatches", () => {
    const report = buildReport({
      msRows: [msRows[0]],
      members: [member("m-1", "ms-1", 500)],
    });
    expect(planApply(report).action).toBe("noop");
  });
});
