import { describe, expect, it } from "vitest";
import {
  allows,
  canStack,
  selectStackablePromotions,
  type PartnersLookup,
  type StackCandidate,
} from "./promotion-combination.js";

const EMPTY: PartnersLookup = () => new Set<string>();

function partners(map: Record<string, string[]>): PartnersLookup {
  return (id) => new Set(map[id] ?? []);
}

function promo(id: string, mode: StackCandidate["combinationMode"]): StackCandidate {
  return { id, combinationMode: mode };
}

describe("allows", () => {
  it("none never allows", () => {
    expect(allows(promo("a", "none"), promo("b", "all"), EMPTY)).toBe(false);
    expect(allows(promo("a", "none"), promo("b", "selected"), partners({ b: ["a"] }))).toBe(false);
  });

  it("all always allows", () => {
    expect(allows(promo("a", "all"), promo("b", "none"), EMPTY)).toBe(true);
    expect(allows(promo("a", "all"), promo("b", "all"), EMPTY)).toBe(true);
  });

  it("selected allows only listed partners", () => {
    const lookup = partners({ a: ["b"] });
    expect(allows(promo("a", "selected"), promo("b", "none"), lookup)).toBe(true);
    expect(allows(promo("a", "selected"), promo("c", "all"), lookup)).toBe(false);
  });

  it("a promotion never allows itself", () => {
    expect(allows(promo("a", "all"), promo("a", "all"), EMPTY)).toBe(false);
  });
});

describe("canStack", () => {
  it("requires both sides to allow", () => {
    // a=all allows everything, b=none allows nothing -> no stacking
    expect(canStack(promo("a", "all"), promo("b", "none"), EMPTY)).toBe(false);
    // both selected and cross-listed -> stacking
    const lookup = partners({ a: ["b"], b: ["a"] });
    expect(canStack(promo("a", "selected"), promo("b", "selected"), lookup)).toBe(true);
    // one-sided listing is not enough
    const oneSided = partners({ a: ["b"] });
    expect(canStack(promo("a", "selected"), promo("b", "selected"), oneSided)).toBe(false);
  });
});

describe("selectStackablePromotions", () => {
  it("keeps the first candidate and blocks the rest in none-mode", () => {
    const result = selectStackablePromotions(
      [promo("a", "none"), promo("b", "all"), promo("c", "all")],
      EMPTY,
    );
    expect(result.map((p) => p.id)).toEqual(["a"]);
  });

  it("stacks everything when all candidates are all-mode", () => {
    const result = selectStackablePromotions(
      [promo("a", "all"), promo("b", "all"), promo("c", "all")],
      EMPTY,
    );
    expect(result.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("selected candidate stacks only with partners already selected", () => {
    // a selected [b]: a+b stack; c is not listed -> dropped
    const result = selectStackablePromotions(
      [promo("a", "selected"), promo("b", "selected"), promo("c", "all")],
      partners({ a: ["b"], b: ["a"] }),
    );
    expect(result.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("selected stacks with an all-mode partner it lists", () => {
    // a selected [b] allows b; b=all allows a -> both apply
    const result = selectStackablePromotions(
      [promo("a", "selected"), promo("b", "all")],
      partners({ a: ["b"] }),
    );
    expect(result.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("selected does not stack with an all-mode partner it does not list", () => {
    const result = selectStackablePromotions(
      [promo("a", "selected"), promo("b", "all")],
      partners({ a: ["c"] }),
    );
    expect(result.map((p) => p.id)).toEqual(["a"]);
  });

  it("a later all-mode promotion cannot bypass an excluded partner", () => {
    // a selected [b], b none -> only a; then c=all stacks with a (a allows c? no) -> dropped
    const result = selectStackablePromotions(
      [promo("a", "selected"), promo("b", "none"), promo("c", "all")],
      partners({ a: ["b"] }),
    );
    expect(result.map((p) => p.id)).toEqual(["a"]);
  });

  it("checks each candidate against every already selected promotion", () => {
    // a=all, b=all, c selected [a] only -> c stacks with a but not with b -> dropped
    const result = selectStackablePromotions(
      [promo("a", "all"), promo("b", "all"), promo("c", "selected")],
      partners({ c: ["a"] }),
    );
    expect(result.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("returns an empty list for no candidates", () => {
    expect(selectStackablePromotions([], EMPTY)).toEqual([]);
  });
});
