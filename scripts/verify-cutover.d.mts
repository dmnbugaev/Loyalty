/** Types for the pure, testable core of verify-cutover.mjs. */

/** Exit code when the snapshot has issues or was taken unstably. */
export const EXIT_ISSUES: number;

/* ------------------------------ helpers ------------------------------ */

/** normalizePhone variant that returns null instead of throwing. */
export function normalizePhoneSafe(
  input: string | null | undefined,
): string | null;

/**
 * Strict source-bonus classification: the verifier must flag what the
 * mirror silently clamps (Math.trunc / Math.max(0, …)).
 */
export function classifyBonus(
  raw: unknown,
):
  | { ok: true; value: number }
  | { ok: false; kind: "nonInteger" | "negative" | "invalid" };

/** PII-safe phone rendering for the aggregate JSON: keeps the edges only. */
export function maskPhone(phone: string | null): string;

/* ------------------------------ retries ------------------------------ */

/** Minimal structural subset of fetch's Response used by the retry wrapper. */
export interface ResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

/** True for 429/500/502/503/504 — transient statuses worth retrying. */
export function isRetryableStatus(status: number): boolean;

/**
 * Capped exponential backoff with jitter: 2s·2^attempt capped at 60s, scaled
 * into [0.5, 1.0] by the injected random source.
 */
export function retryDelayMs(attempt: number, random?: () => number): number;

export interface RetryOptions {
  fetchImpl?: (
    url: string,
    init?: { headers?: Record<string, string> },
  ) => Promise<ResponseLike>;
  sleep?: (ms: number) => Promise<void>;
  /** Total tries including the first one (default 5) — retries are bounded. */
  maxAttempts?: number;
  random?: () => number;
  /** Name used in the final error, e.g. "MoySklad". */
  label?: string;
  /** Sanitized URL shown in the final error (secrets masked). */
  errorUrl?: string;
}

/**
 * Bounded GET-only retry: transient statuses and network errors are retried
 * up to maxAttempts; permanent statuses are returned for the caller. The
 * final error names the label, url, attempt count and last failure.
 */
export function fetchWithRetries(
  url: string,
  init?: { headers?: Record<string, string> },
  options?: RetryOptions,
): Promise<ResponseLike>;

/** Masks the instance token in /v1/{token}/… paths — errors never leak it. */
export function sanitizeTeycaPath(path: string): string;

/**
 * Throws when the variable is absent — never process.exit, so buffered
 * stdout and finally blocks (DB cleanup) survive the failure.
 */
export function requireEnv(name: string): string;

/* ------------------------------ fixtures ------------------------------ */

/** Raw Teyca pass as read from the API — bonus is NOT pre-sanitized. */
export interface TeycaPassRow {
  userId: string;
  phone: string;
  bonusRaw: unknown;
  firstName: string | null;
  lastName: string | null;
}

/** Raw MoySklad counterparty — bonusPoints is NOT pre-sanitized. */
export interface MsCounterpartyRow {
  id: string;
  name: string;
  phone: string;
  bonusRaw: unknown;
}

export interface MsStoreRow {
  id: string;
  name: string;
  archived: boolean;
}

/** Loya member joined with its account, decoded for comparison. */
export interface MemberSnapshotRow {
  memberId: string;
  phone: string;
  firstName: string | null;
  lastName: string | null;
  /** NULL when the LEFT JOIN found no account row — a blocking finding. */
  balancePoints: number | null;
  /** external_refs->'teycaBalances': teyca userId → mirrored bonus. */
  teycaBalances: Record<string, number>;
  legacyTeycaUserId: string | null;
  legacyTeycaBalance: number | null;
  msCounterpartyId: string | null;
}

export type ExceptionSection =
  | "invalid_phone"
  | "invalid_bonus"
  | "duplicate_source"
  | "missing_card"
  | "extra_card"
  | "duplicate_owner"
  | "owner_mismatch"
  | "mirror_value_mismatch"
  | "balance_mismatch"
  | "duplicate_ms_link"
  | "unlinked_member"
  | "unlinked_counterparty";

/** One finding; PII fields are present here but never in the default JSON. */
export interface VerifyException {
  section: ExceptionSection;
  tenant: string;
  memberId: string | null;
  phone: string | null;
  name: string | null;
  /** Teyca userId or MoySklad counterparty id. */
  sourceId: string | null;
  /** Source-side value (bonus / bonusPoints), when applicable. */
  sourceValue: number | null;
  /** Loya-side value (account balance), when applicable. */
  loyValue: number | null;
  delta: number | null;
  details: string;
}

/* --------------------------- Teyca compare --------------------------- */

export interface TeycaTotals {
  sourceCards: number;
  /** Unique source cards that passed phone/bonus validation. */
  validCards: number;
  sourceBonusSum: number;
  linked: number;
  missing: number;
  extra: number;
  duplicateSource: number;
  duplicateOwners: number;
  ownerMismatch: number;
  /** Stored teycaBalances[userId] ≠ source bonus on a uniquely-owned card. */
  mirrorMismatch: number;
  balanceMismatch: number;
  invalidPhone: number;
  invalidBonus: number;
}

export interface TeycaComparison {
  exceptions: VerifyException[];
  totals: TeycaTotals;
}

/**
 * Compares the full Teyca walk with members/accounts/external_refs:
 * missing/extra/duplicate cards, duplicate and phone-mismatched owners and
 * per-member balance drift (sum of the member's source cards vs account).
 */
export function buildTeycaComparison(input: {
  tenant: string;
  passes: TeycaPassRow[];
  members: MemberSnapshotRow[];
}): TeycaComparison;

/* -------------------------- MoySklad compare -------------------------- */

export interface LinkTotals {
  sourceRows: number;
  linked: number;
  balanceMismatch: number;
  duplicates: number;
  unlinkedMembers: number;
  unlinkedMs: number;
  invalidBonus: number;
}

export interface LinkComparison {
  exceptions: VerifyException[];
  totals: LinkTotals;
}

/**
 * Compares MoySklad counterparties with members linked via
 * external_refs.msCounterpartyId. compareBalances is true only for the
 * network whose authoritative source is bonusPoints (Bunker); otherwise
 * only coverage problems (duplicates, unlinked members) are reported.
 */
export function buildLinkComparison(input: {
  tenant: string;
  msRows: MsCounterpartyRow[];
  members: MemberSnapshotRow[];
  compareBalances: boolean;
}): LinkComparison;

/* ------------------------------ stores ------------------------------ */

export interface StoresCheck {
  moyskladTotal: number;
  skippedArchived: number;
  mapped: number;
  unmapped: { id: string; name: string }[];
}

export function buildStoresCheck(input: {
  tenant: string;
  msStores: MsStoreRow[];
  mappedIds: Set<string>;
}): StoresCheck;

/* ------------------------------ summary ------------------------------ */

export interface LedgerCounts {
  accountsChecked: number;
  balanceMismatch: number;
  chainViolations: number;
  negativeBalance: number;
  lotsMismatch: number;
  orphanEntries: number;
  orphanRelated: number;
  orphanLots: number;
  danglingLotSource: number;
  expiredLotsWithPoints: number;
}

export interface OutboxCounts {
  failed: number;
  byType: Record<string, number>;
}

/** meta.size of the paged source at the first and last page. */
export interface SourceSizeWatch {
  first: number | null;
  final: number | null;
  changed: boolean;
}

export interface TenantVerification {
  slug: string;
  clean: boolean;
  issues: number;
  blockers: string[];
  sourceSize: SourceSizeWatch;
  /** Members without an accounts row (LEFT JOIN gap) — always blocking. */
  membersWithoutAccount: number;
  teyca: TeycaTotals | null;
  moysklad: LinkTotals | null;
  stores: StoresCheck | null;
  ledger: LedgerCounts;
  outbox: OutboxCounts;
}

/**
 * Aggregates every section into issues/blockers and the clean verdict.
 * An unstable source snapshot (meta.size changed mid-walk) is an issue by
 * itself and can never be reported as clean.
 */
export function finalizeTenant(input: {
  slug: string;
  teyca?: TeycaComparison | null;
  ms?: LinkComparison | null;
  stores?: StoresCheck | null;
  ledger: LedgerCounts;
  outbox: OutboxCounts;
  sourceSize: SourceSizeWatch;
  /** Count of members whose LEFT JOIN found no account row. */
  membersWithoutAccount?: number;
}): TenantVerification;

/** 0 when every tenant is clean, EXIT_ISSUES otherwise. */
export function exitCodeFor(tenants: TenantVerification[]): number;

/** One CSV row per exception, `section` first (contains PII — opt-in file). */
export function buildExceptionsCsv(exceptions: VerifyException[]): string;

/** Exception view without PII: phones masked, names omitted entirely. */
export interface MaskedSample {
  section: ExceptionSection;
  memberId: string | null;
  phone: string;
  sourceId: string | null;
  sourceValue: number | null;
  loyValue: number | null;
  delta: number | null;
  details: string;
}

/** PII-free sample view of exceptions for the aggregate JSON (≤ 100 rows). */
export function maskedSamples(exceptions: VerifyException[]): MaskedSample[];
