export interface ImportRow {
  /** Raw phone from the source; normalized inside the processor. */
  phone: string;
  /** Points balance; opening entry is created when > 0. */
  balance: number;
  firstName?: string | null;
  lastName?: string | null;
  middleName?: string | null;
  externalRefs?: { teycaUserId?: string; msCounterpartyId?: string };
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
  errorSamples: string[];
}

export interface BatchReport {
  batchId: string;
  source: ImportSource;
  dryRun: boolean;
  stats: BatchStats;
}
