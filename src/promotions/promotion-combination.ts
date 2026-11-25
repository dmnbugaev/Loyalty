/**
 * Promotion stacking (ADR 0011). Which promotions may apply to the same
 * accrual — pure math, no DB and no framework.
 *
 * Every promotion declares a combination mode:
 * - `none`     — exclusive: never stacks with anything (the historical default);
 * - `all`      — stacks with any other promotion;
 * - `selected` — stacks only with the promotions listed in promotion_combinations.
 *
 * Pairwise stacking is symmetric by conjunction: A and B may stack only when
 * A allows B AND B allows A. This lets a marketer forbid one specific pair
 * from either side ("среда 10% × двойной кешбэк").
 */

export const COMBINATION_MODES = ["none", "all", "selected"] as const;

export type CombinationMode = (typeof COMBINATION_MODES)[number];

/** A promotion as the stacking selector sees it (already time/store-valid). */
export interface StackCandidate {
  id: string;
  combinationMode: CombinationMode;
}

/** Allow-list of a `selected`-mode promotion by its id. */
export type PartnersLookup = (promotionId: string) => ReadonlySet<string>;

/** Does `a` allow stacking with `b`? Only `a`'s own mode decides. */
export function allows(
  a: StackCandidate,
  b: StackCandidate,
  partnersOf: PartnersLookup,
): boolean {
  if (a.id === b.id) return false;
  switch (a.combinationMode) {
    case "all":
      return true;
    case "none":
      return false;
    case "selected":
      return partnersOf(a.id).has(b.id);
  }
}

/** Both sides must allow (ADR 0011). */
export function canStack(
  a: StackCandidate,
  b: StackCandidate,
  partnersOf: PartnersLookup,
): boolean {
  return allows(a, b, partnersOf) && allows(b, a, partnersOf);
}

/**
 * Greedy selection in the given order (callers pass candidates already
 * ordered by priority asc, createdAt asc): the first candidate always
 * applies, every next one applies only when it stacks with ALL already
 * selected promotions.
 */
export function selectStackablePromotions<T extends StackCandidate>(
  candidates: T[],
  partnersOf: PartnersLookup,
): T[] {
  const selected: T[] = [];
  for (const candidate of candidates) {
    if (selected.every((s) => canStack(s, candidate, partnersOf))) {
      selected.push(candidate);
    }
  }
  return selected;
}
