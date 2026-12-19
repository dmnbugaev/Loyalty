/**
 * Cross-path claim for one MoySklad return document (2026-12-20): the same
 * return reaches Loya twice — the POS calls the LoyaltyAPI
 * /retailsalesreturn endpoint while MoySklad also fires the legacy webhook
 * (kept alive for the not-yet-migrated stores of a partially cut-over
 * network). Each path refunds the purchase it matched; without a shared
 * claim both would refund — and a double refund reverses points twice (the
 * legacy matcher binds by exact sum, so it can even pick a DIFFERENT old
 * receipt when the actual sale was a LoyaltyAPI-finalized one).
 *
 * The claim is an audit row whose eventKey is unique per return id. Returns
 * true when the caller owns the compensation: either it just claimed the
 * return, or an earlier claim by the SAME source exists (its refund failed
 * and the outbox retries — the over-refund guard keeps that safe). A claim
 * by the OTHER source means the return is handled elsewhere: false, skip.
 */
import { and, eq } from "drizzle-orm";
import { auditLogs } from "../database/schema.js";
import { type Db } from "../database/database.module.js";

export type ReturnCompensationSource = "legacy_webhook" | "loyaltyapi";

export async function claimReturnCompensation(
  db: Db,
  tenantId: string,
  returnId: string,
  source: ReturnCompensationSource,
): Promise<boolean> {
  const eventKey = `return.claim:${returnId}`;
  const claimed = await db
    .insert(auditLogs)
    .values({
      tenantId,
      actorType: "system",
      action: "return.compensation.claim",
      entityType: "retailsalesreturn",
      entityId: returnId,
      eventKey,
      details: { source },
    })
    .onConflictDoNothing()
    .returning({ id: auditLogs.id });
  if (claimed.length > 0) return true;
  const [existing] = await db
    .select({ details: auditLogs.details })
    .from(auditLogs)
    .where(and(eq(auditLogs.eventKey, eventKey), eq(auditLogs.tenantId, tenantId)))
    .limit(1);
  const claimedSource =
    (existing?.details as { source?: ReturnCompensationSource } | null)?.source ?? null;
  return claimedSource === source;
}
