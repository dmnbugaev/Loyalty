import { periodEndExclusive, periodOf, previousPeriod } from "./period.js";

describe("calendar periods (Europe/Moscow)", () => {
  it("labels a moment with its local month", () => {
    // 2026-11-30 23:30 UTC is already 2026-12-01 02:30 in Moscow
    expect(periodOf(new Date("2026-11-30T23:30:00Z"))).toBe("2026-12");
    expect(periodOf(new Date("2026-12-01T02:30:00Z"))).toBe("2026-12");
    expect(periodOf(new Date("2026-11-30T20:59:00Z"))).toBe("2026-11");
  });

  it("previous period crosses the year boundary", () => {
    expect(previousPeriod("2026-01")).toBe("2025-12");
    expect(previousPeriod("2026-11")).toBe("2026-10");
  });

  it("period end is local midnight of the next month (UTC+3)", () => {
    expect(periodEndExclusive("2026-11").toISOString()).toBe("2026-11-30T21:00:00.000Z");
    expect(periodEndExclusive("2026-12").toISOString()).toBe("2026-12-31T21:00:00.000Z");
  });

  it("points earned in November live until the end of January (+2 months)", () => {
    expect(periodEndExclusive("2026-11", 2).toISOString()).toBe("2027-01-31T21:00:00.000Z");
    expect(periodEndExclusive("2026-12", 2).toISOString()).toBe("2027-02-28T21:00:00.000Z");
  });

  it("rejects malformed periods", () => {
    expect(() => periodEndExclusive("2026-13")).toThrow();
    expect(() => periodEndExclusive("gibberish")).toThrow();
  });
});
