export interface ImportRow {
  /** Raw phone from the source; normalized inside the processor. */
  phone: string;
  /** Points balance; opening entry is created when > 0. */
  balance: number;
  firstName?: string | null;
  lastName?: string | null;
  middleName?: string | null;
  externalRefs?: {
    teycaUserId?: string;
    /** All Teyca card/user ids merged into this row (duplicate phones). */
    teycaUserIds?: string[];
    msCounterpartyId?: string;
    /** All distinct MoySklad counterparty ids of a conflicting duplicate group. */
    msCounterpartyIds?: string[];
  };
  /** Parser-level validation error: the row is recorded as an error, never imported. */
  parseError?: string;
  /** 1-based row number in the source file (for audit/error messages). */
  sourceRow?: number;
  raw: Record<string, unknown>;
}

export type ImportSource = "teyca" | "moysklad";

export interface BatchStats {
  total: number;
  imported: number;
  skipped: number;
  errors: number;
  /** Sum of opening points planned/written. */
  openingPoints: number;
  /** Sum of balances in the source rows (reconciliation reference). */
  sourceBalanceSum: number;
  /** Source rows absorbed into aggregated duplicates (total = rows - mergedRows). */
  mergedRows: number;
  errorSamples: string[];
}

export interface BatchReport {
  batchId: string;
  source: ImportSource;
  dryRun: boolean;
  stats: BatchStats;
}
