import { sql } from "drizzle-orm";
import type { Db } from "../database/database.module.js";

/** Transaction handle type of the Drizzle database (what db.transaction passes). */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Next member card number for the tenant: max(card_number) + 1, floor 1000001
 * (ADR 0010). Called inside the member-creation transaction; the per-tenant
 * unique index turns concurrent draws into a retryable 23505.
 */
export async function nextCardNumber(tx: Tx, tenantId: string): Promise<number> {
  const rows = await tx.execute(sql`
    select coalesce(max(card_number), 1000000) + 1 as next
    from members
    where tenant_id = ${tenantId}
  `);
  const list =
    (rows as unknown as { rows?: { next: number | string }[] }).rows ??
    (rows as unknown as { next: number | string }[]);
  return Number(list[0].next);
}
