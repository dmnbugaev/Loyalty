/** Types for the pure, testable core of reconcile-bunker-bonuspoints.mjs. */

export interface MsCounterpartyRow {
  id: string;
  name: string;
  phone: string;
  bonusPoints: number;
}

export interface MemberRow {
  member_id: string;
  phone: string | null;
  first_name: string | null;
  last_name: string | null;
  ms_id: string | null;
  /** accounts.updated_at — bumped by every ledger write (points movements). */
  account_updated_at: string | Date | null;
  balance_points: number;
}

export interface LinkedRow {
  memberId: string;
  phone: string | null;
  name: string;
  msId: string;
  msName: string;
  msBonus: number;
  loyBalance: number;
  /** ISO string of accounts.updated_at at snapshot time ("" when null). */
  accountUpdatedAt: string;
  delta: number;
}

export interface DuplicateGroup {
  msId: string;
  members: {
    memberId: string;
    phone: string | null;
    name: string;
    loyBalance: number;
  }[];
}

export interface UnlinkedLoyaRow {
  memberId: string;
  phone: string | null;
  name: string;
  loyBalance: number;
  /** True when a stale msCounterpartyId points at a missing counterparty. */
  hasMsRef: boolean;
}

export interface ReconcileReport {
  linked: LinkedRow[];
  mismatched: LinkedRow[];
  /** Members sharing one msCounterpartyId — excluded from adjustments. */
  duplicates: DuplicateGroup[];
  loyaUnlinked: UnlinkedLoyaRow[];
  loyaUnlinkedNonzero: UnlinkedLoyaRow[];
  /** MS counterparties without a Loya link and bonusPoints ≠ 0. */
  msUnlinked: MsCounterpartyRow[];
  totals: {
    linkedCount: number;
    okCount: number;
    msSum: number;
    loySum: number;
  };
}

/** Exit code when a dry-run finds deltas/duplicates/unlinked balances. */
export const EXIT_ISSUES: number;

export function buildReport(input: {
  msRows: MsCounterpartyRow[];
  members: MemberRow[];
}): ReconcileReport;

/** Deltas + duplicated members + unlinked nonzero balances (both sides). */
export function countBlockingIssues(report: ReconcileReport): number;

/**
 * Exclusions that block --apply: duplicated members, unlinked nonzero
 * balances (both sides) and deltas beyond the API adjustment cap.
 */
export function countApplyBlockers(report: ReconcileReport): number;

/**
 * Preflight decision for --apply, taken before any write: "abort" exits
 * with EXIT_ISSUES without touching the API, "noop" exits 0, "apply"
 * proceeds with the corrections.
 */
export function planApply(
  report: ReconcileReport,
):
  | { action: "abort"; exitCode: number; reason: string }
  | { action: "noop" }
  | { action: "apply" };

/** CSV with a `section` column so exclusions stay visible next to deltas. */
export function buildCsv(report: ReconcileReport): string;

/**
 * Deterministic key bound to the account snapshot (accounts.updated_at):
 * a concurrent/repeated --apply over the same snapshot replays server-side,
 * while a delta that reappears after further points movements gets a fresh
 * key (points movements bump accounts.updated_at, not members.updated_at).
 */
export function adjustmentIdempotencyKey(
  tenantSlug: string,
  row: { memberId: string; delta: number; accountUpdatedAt?: string },
): string;
