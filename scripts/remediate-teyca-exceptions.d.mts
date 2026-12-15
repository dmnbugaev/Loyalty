/** Reviewed, dry-run-gated Teyca exception remediation (ProHook only). */
import type postgres from 'postgres';

export interface RemediationMemberRow {
  member_id: string;
  phone: string;
  external_refs: Record<string, unknown>;
  member_status: string;
  member_updated_at: string | Date | null;
  account_id: string | null;
  account_status: string | null;
  balance_points: number;
  account_updated_at: string | Date | null;
}

export interface ReviewedCsvRow {
  line: number;
  userId: string;
  phone: string;
  acceptedBonus: number | null;
  reviewed: boolean;
  issues: string[];
}

export interface RemediationPlanRow extends ReviewedCsvRow {
  memberId: string | null;
  accountId: string | null;
  createMember: boolean;
  createAccount: boolean;
  balanceBefore: number;
  targetBalance: number;
  delta: number;
  mirrorBefore: Record<string, number>;
  mirrorAfter: Record<string, number>;
  mirrorChanged: boolean;
  externalRefsBefore: Record<string, unknown>;
  accountUpdatedAt: string | null;
}

export interface RemediationPlan {
  version: 1;
  dryRun: boolean;
  tenantSlug: 'prohook' | string;
  /** Populated by dryRunRemediation for super-admin API scope. */
  tenantId?: string;
  inputHash: string;
  sourceFingerprint: string;
  applyEligible: boolean;
  issues: string[];
  rows: RemediationPlanRow[];
}

export type SqlClient = ReturnType<typeof postgres>;

export const EXIT_ISSUES: number;

export function normalizeReviewedPhone(value: unknown): string | null;
export function parseReviewedCsv(csvText: string): ReviewedCsvRow[];
export function buildRemediationPlan(input: {
  csvText: string;
  tenantSlug?: string;
  members: RemediationMemberRow[];
}): RemediationPlan;
export function assertApplyAllowed(
  dryRun: RemediationPlan,
  current: RemediationPlan,
): void;
export function remediationIdempotencyKey(
  tenantSlug: string,
  row: {
    memberId: string;
    userId: string;
    acceptedBonus: number;
    delta: number;
    targetBalance: number;
    accountUpdatedAt?: string | null;
  },
): string;

export function remediationOperationId(
  plan: RemediationPlan,
  row: RemediationPlanRow,
  index: number,
): string;

export function dryRunRemediation(input: {
  sql: SqlClient;
  csvText: string;
  tenantSlug?: string;
}): Promise<RemediationPlan>;

export interface RemediationApplyResult {
  operationId: string;
  userId: string;
  memberId: string;
  accountId: string;
  delta: number;
  idempotencyKey: string;
  eventKey: string | null;
  status: 'applied' | 'noop';
  replayed: boolean;
}

export function applyRemediation(input: {
  sql: SqlClient;
  csvText: string;
  plan: RemediationPlan;
  tenantSlug?: string;
  apiUrl: string;
  adminToken: string;
  fetchImpl?: typeof fetch;
}): Promise<RemediationApplyResult[]>;
