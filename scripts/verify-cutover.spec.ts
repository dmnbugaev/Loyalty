import { describe, expect, it } from "vitest";
import {
  EXIT_ISSUES,
  buildExceptionsCsv,
  buildLinkComparison,
  buildStoresCheck,
  buildTeycaComparison,
  classifyBonus,
  exitCodeFor,
  fetchWithRetries,
  finalizeTenant,
  isRetryableStatus,
  maskPhone,
  maskedSamples,
  normalizePhoneSafe,
  requireEnv,
  retryDelayMs,
  sanitizeTeycaPath,
  type LedgerCounts,
  type MemberSnapshotRow,
  type MsCounterpartyRow,
  type ResponseLike,
  type TeycaPassRow,
} from "./verify-cutover.mjs";

/* ------------------------------ fixtures ------------------------------ */

function pass(
  userId: string,
  phone: string,
  bonusRaw: unknown,
): TeycaPassRow {
  return {
    userId,
    phone,
    bonusRaw,
    firstName: `F${userId}`,
    lastName: `L${userId}`,
  };
}

function member(
  memberId: string,
  phone: string,
  balancePoints: number,
  refs: Partial<
    Pick<
      MemberSnapshotRow,
      "teycaBalances" | "legacyTeycaUserId" | "legacyTeycaBalance" | "msCounterpartyId"
    >
  > = {},
): MemberSnapshotRow {
  return {
    memberId,
    phone,
    firstName: `F${memberId}`,
    lastName: `L${memberId}`,
    balancePoints,
    teycaBalances: refs.teycaBalances ?? {},
    legacyTeycaUserId: refs.legacyTeycaUserId ?? null,
    legacyTeycaBalance: refs.legacyTeycaBalance ?? null,
    msCounterpartyId: refs.msCounterpartyId ?? null,
  };
}

// Teyca source fixture: valid, invalid, duplicated, orphaned cards.
const teycaPasses: TeycaPassRow[] = [
  pass("1001", "+7 (900) 111-22-33", 500), // valid → m-1
  pass("1002", "8 (900) 111-22-33", "300"), // valid string bonus → m-1 too
  pass("1003", "bad-phone", 100), // invalid phone
  pass("1004", "79003334455", 12.5), // non-integer bonus
  pass("1005", "79004445566", -10), // negative bonus
  pass("1006", "79005556677", 200), // duplicate source card (with 1006/250)
  pass("1006", "79005556677", 250), // …second occurrence
  pass("1007", "79006667788", 400), // owner with a different phone
  pass("1008", "79007778899", 50), // missing in Loya
  pass("1009", "79008889900", 700), // two owners
  pass("1010", "79009990011", 100), // balance mismatch (+10)
  pass("1011", "79101112233", 60), // legacy-ref member, ok
];

const teycaMembers: MemberSnapshotRow[] = [
  member("m-1", "79001112233", 800, {
    teycaBalances: { "1001": 500, "1002": 300 },
  }),
  member("m-2", "79000000000", 400, { teycaBalances: { "1007": 400 } }),
  member("m-3", "79008889900", 700, { teycaBalances: { "1009": 700 } }),
  member("m-4", "79008889901", 0, { teycaBalances: { "1009": 700 } }),
  member("m-5", "79011111111", 150, { teycaBalances: { "1099": 150 } }), // extra
  member("m-6", "79009990011", 90, { teycaBalances: { "1010": 100 } }),
  member("m-legacy", "79101112233", 60, {
    legacyTeycaUserId: "1011",
    legacyTeycaBalance: 60,
  }),
  member("m-7", "79005556677", 200, { teycaBalances: { "1006": 200 } }),
  member("m-invalid-owner", "79022222222", 12, {
    teycaBalances: { "1004": 12 }, // owns a card the source marks invalid
  }),
];

const zeroLedger: LedgerCounts = {
  accountsChecked: 10,
  balanceMismatch: 0,
  chainViolations: 0,
  negativeBalance: 0,
  lotsMismatch: 0,
  orphanEntries: 0,
  orphanRelated: 0,
  orphanLots: 0,
  danglingLotSource: 0,
  expiredLotsWithPoints: 0,
};

/* ------------------------------ helpers ------------------------------ */

describe("normalizePhoneSafe", () => {
  it("normalizes +7/8/10-digit Russian numbers to 7XXXXXXXXXX", () => {
    expect(normalizePhoneSafe("+7 (900) 111-22-33")).toBe("79001112233");
    expect(normalizePhoneSafe("89002223344")).toBe("79002223344");
    expect(normalizePhoneSafe("9003334455")).toBe("79003334455");
  });

  it("returns null instead of throwing on garbage", () => {
    expect(normalizePhoneSafe("bad-phone")).toBeNull();
    expect(normalizePhoneSafe("123")).toBeNull();
    expect(normalizePhoneSafe("")).toBeNull();
    expect(normalizePhoneSafe(null)).toBeNull();
    expect(normalizePhoneSafe(undefined)).toBeNull();
  });
});

describe("classifyBonus", () => {
  it("accepts integer numbers and numeric strings", () => {
    expect(classifyBonus(500)).toEqual({ ok: true, value: 500 });
    expect(classifyBonus("300")).toEqual({ ok: true, value: 300 });
    expect(classifyBonus(0)).toEqual({ ok: true, value: 0 });
    expect(classifyBonus(null)).toEqual({ ok: true, value: 0 });
    expect(classifyBonus(undefined)).toEqual({ ok: true, value: 0 });
  });

  it("flags non-integer, negative and non-numeric values", () => {
    expect(classifyBonus(12.5)).toEqual({ ok: false, kind: "nonInteger" });
    expect(classifyBonus("12.5")).toEqual({ ok: false, kind: "nonInteger" });
    expect(classifyBonus(-10)).toEqual({ ok: false, kind: "negative" });
    expect(classifyBonus("-3")).toEqual({ ok: false, kind: "negative" });
    expect(classifyBonus("abc")).toEqual({ ok: false, kind: "invalid" });
    expect(classifyBonus(Number.NaN)).toEqual({ ok: false, kind: "invalid" });
  });
});

describe("maskPhone", () => {
  it("keeps only the edges of a phone number", () => {
    expect(maskPhone("79001112233")).toBe("7900…2233");
    expect(maskPhone(null)).toBe("");
    expect(maskPhone("123")).toBe("***");
  });
});

/* --------------------------- Teyca compare --------------------------- */

describe("buildTeycaComparison", () => {
  const report = buildTeycaComparison({
    tenant: "prohook",
    passes: teycaPasses,
    members: teycaMembers,
  });

  it("counts source cards and separates valid ones from invalid", () => {
    expect(report.totals.sourceCards).toBe(12);
    // invalid phone (1) + invalid bonus (2) excluded; duplicates counted once.
    expect(report.totals.validCards).toBe(8);
    expect(report.totals.invalidPhone).toBe(1);
    expect(report.totals.invalidBonus).toBe(2);
    // First occurrence wins for sums: 500+300+200+400+50+700+100+60.
    expect(report.totals.sourceBonusSum).toBe(2310);
  });

  it("detects duplicate source cards and uses the first occurrence", () => {
    expect(report.totals.duplicateSource).toBe(1);
    const dup = report.exceptions.find((e) => e.section === "duplicate_source");
    expect(dup).toMatchObject({ sourceId: "1006", sourceValue: 250 });
  });

  it("links cards to exactly one owner and checks the balance", () => {
    expect(report.totals.linked).toBe(6); // 1001,1002,1006,1007,1010,1011
    expect(report.totals.balanceMismatch).toBe(1);
    const mismatch = report.exceptions.find(
      (e) => e.section === "balance_mismatch",
    );
    expect(mismatch).toMatchObject({
      memberId: "m-6",
      sourceValue: 100,
      loyValue: 90,
      delta: 10,
    });
  });

  it("sums multiple cards owned by one member before comparing", () => {
    // m-1 owns 1001+1002 (500+300) against balance 800 — no exception.
    expect(
      report.exceptions.some(
        (e) => e.section === "balance_mismatch" && e.memberId === "m-1",
      ),
    ).toBe(false);
    // m-1 is not an owner-phone mismatch either: both cards share its phone.
    expect(
      report.exceptions.some(
        (e) => e.section === "owner_mismatch" && e.memberId === "m-1",
      ),
    ).toBe(false);
  });

  it("flags cards missing in Loya and stale mirror cards absent from the source", () => {
    expect(report.totals.missing).toBe(1);
    expect(
      report.exceptions.find((e) => e.section === "missing_card"),
    ).toMatchObject({ sourceId: "1008", sourceValue: 50 });
    expect(report.totals.extra).toBe(1);
    expect(
      report.exceptions.find((e) => e.section === "extra_card"),
    ).toMatchObject({ memberId: "m-5", sourceId: "1099" });
  });

  it("flags one card owned by several members and excludes it from linking", () => {
    expect(report.totals.duplicateOwners).toBe(1);
    const dup = report.exceptions.find((e) => e.section === "duplicate_owner");
    expect(dup).toMatchObject({ sourceId: "1009" });
    expect(dup?.details).toContain("m-3");
    expect(dup?.details).toContain("m-4");
    // Neither owner is balance-checked against the ambiguous card.
    expect(
      report.exceptions.some(
        (e) =>
          e.section === "balance_mismatch" &&
          (e.memberId === "m-3" || e.memberId === "m-4"),
      ),
    ).toBe(false);
  });

  it("flags a card whose owner has a different phone", () => {
    expect(report.totals.ownerMismatch).toBe(1);
    expect(
      report.exceptions.find((e) => e.section === "owner_mismatch"),
    ).toMatchObject({ memberId: "m-2", sourceId: "1007" });
  });

  it("treats legacy teycaUserId/teycaBalance refs as owned cards", () => {
    expect(
      report.exceptions.some(
        (e) => e.section === "missing_card" && e.sourceId === "1011",
      ),
    ).toBe(false);
    expect(
      report.exceptions.some((e) => e.memberId === "m-legacy"),
    ).toBe(false);
  });

  it("ignores invalid source cards for ownership and balance checks", () => {
    // m-invalid-owner holds 1004 which is invalid in the source — no noise.
    expect(
      report.exceptions.some((e) => e.memberId === "m-invalid-owner"),
    ).toBe(false);
  });

  it("flags a stored mirror value that disagrees with the source bonus", () => {
    // Regression: source=500, account=500, mirror teycaBalances=400 — the
    // account comparison alone used to call this clean.
    const drifted = buildTeycaComparison({
      tenant: "prohook",
      passes: [pass("1001", "79001112233", 500)],
      members: [
        member("m-1", "79001112233", 500, { teycaBalances: { "1001": 400 } }),
      ],
    });
    expect(drifted.totals.balanceMismatch).toBe(0);
    expect(drifted.totals.mirrorMismatch).toBe(1);
    expect(
      drifted.exceptions.find((e) => e.section === "mirror_value_mismatch"),
    ).toMatchObject({
      memberId: "m-1",
      sourceId: "1001",
      sourceValue: 500,
      loyValue: 400,
      delta: 100,
    });
  });

  it("stays silent when mirror, source and account agree", () => {
    const clean = buildTeycaComparison({
      tenant: "prohook",
      passes: [pass("1001", "79001112233", 500)],
      members: [
        member("m-1", "79001112233", 500, { teycaBalances: { "1001": 500 } }),
      ],
    });
    expect(clean.totals.mirrorMismatch).toBe(0);
    expect(clean.exceptions).toHaveLength(0);
  });

  it("produces one exception per issue with tenant attached", () => {
    expect(report.exceptions).toHaveLength(9);
    expect(report.exceptions.every((e) => e.tenant === "prohook")).toBe(true);
    const sections = report.exceptions.map((e) => e.section).sort();
    expect(sections).toEqual(
      [
        "balance_mismatch",
        "duplicate_owner",
        "duplicate_source",
        "extra_card",
        "invalid_bonus",
        "invalid_bonus",
        "invalid_phone",
        "missing_card",
        "owner_mismatch",
      ].sort(),
    );
  });
});

/* -------------------------- MoySklad compare -------------------------- */

const msRows: MsCounterpartyRow[] = [
  { id: "ms-1", name: "Ivan", phone: "79001", bonusRaw: 500 },
  { id: "ms-2", name: "Petr", phone: "79002", bonusRaw: 300 },
  { id: "ms-3", name: "Sidr", phone: "79003", bonusRaw: 700 },
  { id: "ms-lonely", name: "NoLink", phone: "79009", bonusRaw: 150 },
  { id: "ms-zero", name: "Zero", phone: "79010", bonusRaw: 0 },
  { id: "ms-bad", name: "Bad", phone: "79011", bonusRaw: 12.5 },
  { id: "ms-neg", name: "Neg", phone: "79012", bonusRaw: -5 },
];

const msMembers: MemberSnapshotRow[] = [
  member("m-1", "79001", 500, { msCounterpartyId: "ms-1" }),
  member("m-2", "79002", 100, { msCounterpartyId: "ms-2" }), // delta +200
  member("m-3a", "79003", 700, { msCounterpartyId: "ms-3" }),
  member("m-3b", "79004", 0, { msCounterpartyId: "ms-3" }),
  member("m-4", "79005", 250), // unlinked, nonzero
  member("m-5", "79006", 0), // unlinked, zero — sales would skip
  member("m-stale", "79007", 40, { msCounterpartyId: "ms-gone" }),
];

describe("buildLinkComparison", () => {
  const report = buildLinkComparison({
    tenant: "bunker",
    msRows,
    members: msMembers,
    compareBalances: true,
  });

  it("computes deltas for linked counterparties when balances are compared", () => {
    expect(report.totals.linked).toBe(2);
    expect(report.totals.balanceMismatch).toBe(1);
    expect(
      report.exceptions.find((e) => e.section === "balance_mismatch"),
    ).toMatchObject({
      memberId: "m-2",
      sourceId: "ms-2",
      sourceValue: 300,
      loyValue: 100,
      delta: 200,
    });
  });

  it("detects duplicate msCounterpartyId links and excludes both members", () => {
    expect(report.totals.duplicates).toBe(1);
    const dup = report.exceptions.find(
      (e) => e.section === "duplicate_ms_link",
    );
    expect(dup?.details).toContain("m-3a");
    expect(dup?.details).toContain("m-3b");
    expect(
      report.exceptions.some(
        (e) =>
          e.section === "balance_mismatch" &&
          (e.memberId === "m-3a" || e.memberId === "m-3b"),
      ),
    ).toBe(false);
  });

  it("flags every member without a live link (their sales never accrue)", () => {
    expect(report.totals.unlinkedMembers).toBe(3); // m-4, m-5, m-stale
    const sections = report.exceptions
      .filter((e) => e.section === "unlinked_member")
      .map((e) => e.memberId)
      .sort();
    expect(sections).toEqual(["m-4", "m-5", "m-stale"]);
  });

  it("flags unlinked counterparties with nonzero bonusPoints", () => {
    expect(report.totals.unlinkedMs).toBe(1);
    expect(
      report.exceptions.find((e) => e.section === "unlinked_counterparty"),
    ).toMatchObject({ sourceId: "ms-lonely", sourceValue: 150 });
  });

  it("flags invalid source bonus values without clamping them", () => {
    const invalid = report.exceptions.filter(
      (e) => e.section === "invalid_bonus",
    );
    expect(invalid.map((e) => e.sourceId).sort()).toEqual(["ms-bad", "ms-neg"]);
    expect(report.totals.invalidBonus).toBe(2);
  });

  it("skips balance deltas and ms-side unlinked checks when balances are not authoritative", () => {
    const prohook = buildLinkComparison({
      tenant: "prohook",
      msRows,
      members: msMembers,
      compareBalances: false,
    });
    expect(prohook.totals.balanceMismatch).toBe(0);
    expect(prohook.totals.unlinkedMs).toBe(0);
    expect(
      prohook.exceptions.some((e) => e.section === "balance_mismatch"),
    ).toBe(false);
    expect(
      prohook.exceptions.some((e) => e.section === "unlinked_counterparty"),
    ).toBe(false);
    // Coverage problems remain visible for prohook.
    expect(prohook.totals.duplicates).toBe(1);
    expect(prohook.totals.unlinkedMembers).toBe(3);
  });

  it("tolerates members without accounts (null balance from a LEFT JOIN)", () => {
    const orphan: MemberSnapshotRow = {
      ...member("m-orphan", "79020", 0, { msCounterpartyId: "ms-1" }),
      balancePoints: null,
    };
    const report = buildLinkComparison({
      tenant: "bunker",
      msRows: [msRows[0]],
      members: [orphan],
      compareBalances: true,
    });
    // No crash, no bogus delta against null; the link itself still counts.
    expect(report.totals.linked).toBe(1);
    expect(report.totals.balanceMismatch).toBe(0);
  });
});

/* ------------------------------ stores ------------------------------ */

describe("buildStoresCheck", () => {
  it("lists only non-archived MoySklad stores missing from stores.external_id", () => {
    const check = buildStoresCheck({
      tenant: "prohook",
      msStores: [
        { id: "st-1", name: "Mapped", archived: false },
        { id: "st-2", name: "Unmapped", archived: false },
        { id: "st-3", name: "Old", archived: true },
      ],
      mappedIds: new Set(["st-1"]),
    });
    expect(check).toEqual({
      moyskladTotal: 3,
      skippedArchived: 1,
      mapped: 1,
      unmapped: [{ id: "st-2", name: "Unmapped" }],
    });
  });
});

/* ------------------------------ summary ------------------------------ */

describe("finalizeTenant", () => {
  const cleanTeyca = buildTeycaComparison({
    tenant: "prohook",
    passes: [pass("1001", "79001112233", 500)],
    members: [
      member("m-1", "79001112233", 500, { teycaBalances: { "1001": 500 } }),
    ],
  });
  const cleanLink = buildLinkComparison({
    tenant: "prohook",
    msRows: [msRows[0]],
    members: [member("m-1", "79001", 500, { msCounterpartyId: "ms-1" })],
    compareBalances: false,
  });
  const cleanStores = buildStoresCheck({
    tenant: "prohook",
    msStores: [{ id: "st-1", name: "S", archived: false }],
    mappedIds: new Set(["st-1"]),
  });

  it("is clean when every check is zero and the snapshot is stable", () => {
    const tenant = finalizeTenant({
      slug: "prohook",
      teyca: cleanTeyca,
      ms: cleanLink,
      stores: cleanStores,
      ledger: zeroLedger,
      outbox: { failed: 0, byType: {} },
      sourceSize: { first: 1, final: 1, changed: false },
    });
    expect(tenant.issues).toBe(0);
    expect(tenant.clean).toBe(true);
    expect(tenant.blockers).toEqual([]);
    expect(exitCodeFor([tenant])).toBe(0);
  });

  it("never reports an unstable snapshot as clean even with zero mismatches", () => {
    const tenant = finalizeTenant({
      slug: "prohook",
      teyca: cleanTeyca,
      ms: cleanLink,
      stores: cleanStores,
      ledger: zeroLedger,
      outbox: { failed: 0, byType: {} },
      sourceSize: { first: 72174, final: 72181, changed: true },
    });
    expect(tenant.clean).toBe(false);
    expect(tenant.issues).toBeGreaterThan(0);
    expect(tenant.blockers.join(" ")).toContain("sourceSize");
    expect(exitCodeFor([tenant])).toBe(EXIT_ISSUES);
  });

  it("accumulates issues from every section into blockers", () => {
    const tenant = finalizeTenant({
      slug: "prohook",
      teyca: buildTeycaComparison({
        tenant: "prohook",
        passes: teycaPasses,
        members: teycaMembers,
      }),
      ms: buildLinkComparison({
        tenant: "prohook",
        msRows,
        members: msMembers,
        compareBalances: false,
      }),
      stores: buildStoresCheck({
        tenant: "prohook",
        msStores: [{ id: "st-9", name: "Lost", archived: false }],
        mappedIds: new Set(),
      }),
      ledger: { ...zeroLedger, balanceMismatch: 2, chainViolations: 1 },
      outbox: { failed: 3, byType: { "member.sync_moysklad": 3 } },
      sourceSize: { first: 12, final: 12, changed: false },
    });
    // teyca 9 + ms (1 duplicate + 3 unlinked + 2 invalid bonus) + stores 1
    // + ledger 3 + outbox 3
    expect(tenant.issues).toBe(9 + 6 + 1 + 3 + 3);
    expect(tenant.clean).toBe(false);
    const text = tenant.blockers.join(" ");
    expect(text).toContain("Ledger");
    expect(text).toContain("outbox");
    expect(text).toContain("Склад");
  });

  it("flags members without accounts (LEFT JOIN gap) as blocking", () => {
    const tenant = finalizeTenant({
      slug: "bunker",
      teyca: null,
      ms: buildLinkComparison({
        tenant: "bunker",
        msRows: [msRows[0]],
        members: [member("m-1", "79001", 500, { msCounterpartyId: "ms-1" })],
        compareBalances: true,
      }),
      stores: cleanStores,
      ledger: zeroLedger,
      outbox: { failed: 0, byType: {} },
      sourceSize: { first: 1, final: 1, changed: false },
      membersWithoutAccount: 2,
    });
    expect(tenant.clean).toBe(false);
    expect(tenant.issues).toBe(2);
    expect(tenant.blockers.join(" ")).toContain("без счёта");
  });
});

/* ------------------------- PII / secret safety ------------------------- */

describe("aggregate JSON PII safety", () => {
  it("masks phones everywhere in the serialized samples, details included", () => {
    const report = buildTeycaComparison({
      tenant: "prohook",
      passes: teycaPasses,
      members: teycaMembers,
    });
    const json = JSON.stringify(maskedSamples(report.exceptions));
    // The owner-mismatched card's source phone and its owner's phone.
    expect(json).not.toContain("79006667788");
    expect(json).not.toContain("79000000000");
    expect(json).toContain("7900…0000"); // masked owner phone
    expect(json).toContain("7900…7788"); // masked source phone in details
    // Member names never reach the aggregate view.
    expect(json).not.toContain('"name"');
    expect(json).not.toContain("Fm-2");
    expect(json).not.toContain("F1007");
  });
});

describe("Teyca token sanitization", () => {
  it("masks the instance token segment of API paths", () => {
    expect(
      sanitizeTeycaPath("/v1/SECRET_TOKEN/passes?limit=100&offset=0"),
    ).toBe("/v1/***/passes?limit=100&offset=0");
    expect(sanitizeTeycaPath("/v1/authorization")).toBe("/v1/authorization");
  });

  it("fetchWithRetries final error never contains the token", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(fakeResponse(502)));
    const error = await fetchWithRetries(
      "https://api.teyca.ru/v1/SECRET_TOKEN/passes?offset=0",
      {},
      {
        fetchImpl,
        sleep: noSleep,
        maxAttempts: 2,
        label: "Teyca",
        errorUrl: "https://api.teyca.ru/v1/***/passes?offset=0",
      },
    ).then(
      () => {
        throw new Error("should have thrown");
      },
      (caught: unknown) => caught as Error,
    );
    expect(error.message).not.toContain("SECRET_TOKEN");
    expect(error.message).toContain("/v1/***/passes");
    expect(error.message).toContain("502");
  });
});

describe("requireEnv", () => {
  it("throws instead of terminating the process, so finally blocks run", () => {
    expect(() => requireEnv("VERIFY_CUTOVER_DEFINITELY_MISSING")).toThrow(
      /Missing VERIFY_CUTOVER_DEFINITELY_MISSING/,
    );
  });
});

/* ------------------------------ retries ------------------------------ */

function fakeResponse(status: number, body = ""): ResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
  };
}

const noSleep = () => Promise.resolve();

describe("isRetryableStatus", () => {
  it("marks 429 and the transient 5xx as retryable", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isRetryableStatus(status)).toBe(true);
    }
  });

  it("never retries success or permanent client errors", () => {
    for (const status of [200, 201, 400, 401, 403, 404, 409, 422]) {
      expect(isRetryableStatus(status)).toBe(false);
    }
  });
});

describe("retryDelayMs", () => {
  it("grows exponentially and stays within the jitter bounds", () => {
    expect(retryDelayMs(0, () => 1)).toBe(2_000);
    expect(retryDelayMs(1, () => 1)).toBe(4_000);
    expect(retryDelayMs(2, () => 1)).toBe(8_000);
    expect(retryDelayMs(0, () => 0)).toBe(1_000);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const delay = retryDelayMs(attempt, () => Math.random());
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(60_000);
    }
  });

  it("is capped at 60s no matter how many attempts have passed", () => {
    expect(retryDelayMs(10, () => 1)).toBe(60_000);
    expect(retryDelayMs(20, () => 1)).toBe(60_000);
  });
});

describe("fetchWithRetries", () => {
  it("succeeds after transient 502s and only ever issues GET requests", async () => {
    const queue = [fakeResponse(502), fakeResponse(502), fakeResponse(200, "{}")];
    const fetchImpl = vi.fn(
      (_url: string, _init?: { headers?: Record<string, string> }) =>
        Promise.resolve(queue.shift() ?? fakeResponse(500)),
    );
    const sleeps: number[] = [];
    const response = await fetchWithRetries(
      "https://ms.test/entity/counterparty",
      { headers: { Authorization: "Bearer x" } },
      {
        fetchImpl,
        sleep: (ms: number) => {
          sleeps.push(ms);
          return noSleep();
        },
        maxAttempts: 5,
      },
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
    // GET-only: no method override may ever reach the wire.
    for (const call of fetchImpl.mock.calls) {
      expect((call[1] as { method?: string } | undefined)?.method).toBeUndefined();
    }
  });

  it("fails after the attempt cap with status, url and attempt count", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(fakeResponse(502, "bad gateway")));
    const sleeps: number[] = [];
    await expect(
      fetchWithRetries(
        "https://ms.test/entity/counterparty?offset=85800",
        {},
        {
          fetchImpl,
          sleep: (ms: number) => {
            sleeps.push(ms);
            return noSleep();
          },
          maxAttempts: 3,
          label: "MoySklad",
        },
      ),
    ).rejects.toThrow(/MoySklad.*3.*85800.*502/s);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
  });

  it("retries 429 and network errors, then returns the success", async () => {
    let call = 0;
    const fetchImpl = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.resolve(fakeResponse(429));
      if (call === 2) return Promise.reject(new Error("socket hang up"));
      return Promise.resolve(fakeResponse(200, "{}"));
    });
    const response = await fetchWithRetries(
      "https://api.teyca.ru/v1/x/passes",
      {},
      { fetchImpl, sleep: noSleep, maxAttempts: 4 },
    );
    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry permanent client errors like 401", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(fakeResponse(401)));
    const response = await fetchWithRetries(
      "https://api.teyca.ru/v1/authorization",
      {},
      { fetchImpl, sleep: noSleep, maxAttempts: 4 },
    );
    expect(response.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------- CSV -------------------------------- */

describe("buildExceptionsCsv", () => {
  it("serializes every exception with the section first and quotes escaped", () => {
    const report = buildTeycaComparison({
      tenant: 'pro"hook',
      passes: teycaPasses,
      members: teycaMembers,
    });
    const csv = buildExceptionsCsv(report.exceptions);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toContain("section");
    expect(lines).toHaveLength(1 + report.exceptions.length);
    expect(csv).toContain('"pro""hook"');
    const sections = lines.slice(1).map((line) => line.split(",")[0]);
    expect(sections).toContain('"balance_mismatch"');
    expect(sections).toContain('"duplicate_owner"');
  });
});
