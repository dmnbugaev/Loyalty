import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../database/database.module.js";
import { members } from "../database/schema.js";

/** Transaction handle type of the Drizzle database (what db.transaction passes). */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Advisory-lock key namespace for all msCounterpartyId link writes. */
const LOCK_PREFIX = "ms-counterparty-link";

/**
 * Transaction-scoped advisory lock serializing EVERY writer that links a
 * MoySklad counterparty to a member: the webhook/poller intake
 * (importOneCounterparty), the outbox push (linkMember) and the backfill.
 * hashtextextended maps tenant+msCounterpartyId to one bigint lock id; the
 * lock releases automatically at transaction end. This closes the race where
 * two intakes of one counterparty with DIFFERENT phones both pass the owner
 * check and insert two members — the tenant+phone unique index cannot.
 */
export async function lockMsCounterpartyTx(
  tx: Tx,
  tenantId: string,
  msCounterpartyId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${LOCK_PREFIX}:${tenantId}:${msCounterpartyId}`}, 0))`,
  );
}

export type MsCounterpartyLinkOutcome = "linked" | "already_linked" | "conflict";

/**
 * Links member → counterparty under the shared advisory lock. Ownership is
 * re-checked under the lock: the same member is an idempotent no-op, a
 * DIFFERENT owner is a conflict for manual resolution — a link is never
 * overwritten or duplicated.
 */
export async function linkMsCounterpartyTx(
  tx: Tx,
  tenantId: string,
  memberId: string,
  msCounterpartyId: string,
): Promise<MsCounterpartyLinkOutcome> {
  await lockMsCounterpartyTx(tx, tenantId, msCounterpartyId);

  // Under the lock: who owns this counterparty id right now?
  const [owner] = await tx
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.tenantId, tenantId),
        sql`${members.externalRefs}->>'msCounterpartyId' = ${msCounterpartyId}`,
      ),
    )
    .limit(1);
  if (owner) {
    return owner.id === memberId ? "already_linked" : "conflict";
  }

  // ::text — Postgres не выводит тип параметра внутри jsonb_build_object.
  const updated = await tx
    .update(members)
    .set({
      externalRefs: sql`${members.externalRefs} || jsonb_build_object('msCounterpartyId', ${msCounterpartyId}::text)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(members.id, memberId),
        sql`${members.externalRefs}->>'msCounterpartyId' is null`,
      ),
    )
    .returning({ id: members.id });
  if (updated.length > 0) return "linked";

  // The member slot was filled concurrently (another counterparty id has its
  // own advisory lock): verify what the member is linked to now.
  const [after] = await tx
    .select({ externalRefs: members.externalRefs })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  const current = (after?.externalRefs as Record<string, unknown> | null)?.msCounterpartyId;
  return current === msCounterpartyId ? "already_linked" : "conflict";
}
