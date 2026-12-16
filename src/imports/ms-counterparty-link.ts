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

export type MsCounterpartyAutoOutcome = "linked" | "already_linked" | "aliased";

/**
 * AUTOMATIC link for the duplicate-counterparty cases (Тур Константин,
 * Толстов Егор — one person, several МойСклад counterparty rows created by
 * the касса search). Same shared lock; NEVER steals and NEVER conflicts:
 *   id X unowned            → member becomes the primary owner ("linked");
 *   X owned by the member   → idempotent ("already_linked");
 *   X owned by ANOTHER member (same human — phones matched) → X joins that
 *     member's alias list ("aliased");
 *   the member already has a different primary id → X joins the member's
 *     aliases ("aliased").
 * Aliases live in external_refs.msAliasCounterpartyIds (jsonb array).
 */
export async function linkMsCounterpartyAutoTx(
  tx: Tx,
  tenantId: string,
  memberId: string,
  msCounterpartyId: string,
): Promise<MsCounterpartyAutoOutcome> {
  await lockMsCounterpartyTx(tx, tenantId, msCounterpartyId);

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
    return owner.id === memberId ? "already_linked" : "aliased";
  }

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

  await addMsCounterpartyAliasTx(tx, memberId, msCounterpartyId);
  return "aliased";
}

/** Appends msCounterpartyId to the member's alias list (deduped). */
export async function addMsCounterpartyAliasTx(
  tx: Tx,
  memberId: string,
  msCounterpartyId: string,
): Promise<void> {
  await tx
    .update(members)
    .set({
      externalRefs: sql`jsonb_set(
        case when jsonb_exists(${members.externalRefs}, 'msAliasCounterpartyIds')
          then ${members.externalRefs}
          else ${members.externalRefs} || jsonb_build_object('msAliasCounterpartyIds', '[]'::jsonb)
        end,
        '{msAliasCounterpartyIds}',
        (coalesce(${members.externalRefs}->'msAliasCounterpartyIds', '[]'::jsonb)
          || to_jsonb(${msCounterpartyId}::text))
      )`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(members.id, memberId),
        sql`not jsonb_exists(coalesce(${members.externalRefs}->'msAliasCounterpartyIds', '[]'::jsonb), ${msCounterpartyId})`,
      ),
    );
}

/**
 * Member owning the counterparty id — primary reference or alias list.
 * One query; drives the sale intake resolution for duplicate rows.
 */
export async function findMemberIdByAnyCounterpartyTx(
  tx: Tx,
  tenantId: string,
  msCounterpartyId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.tenantId, tenantId),
        sql`(
          ${members.externalRefs}->>'msCounterpartyId' = ${msCounterpartyId}
          or jsonb_exists(coalesce(${members.externalRefs}->'msAliasCounterpartyIds', '[]'::jsonb), ${msCounterpartyId})
        )`,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}
