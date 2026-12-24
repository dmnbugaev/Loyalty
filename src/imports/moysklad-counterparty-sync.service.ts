import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../database/database.module.js";
import { DB } from "../database/database.module.js";
import { members, outboxEvents, tenants } from "../database/schema.js";
import { OutboxService } from "../outbox/outbox.service.js";
import {
  counterpartyPhoneDigits,
  hasMoyskladToken,
  MoySkladClient,
  MoyskladCounterpartyConflictError,
  type MsCounterparty,
} from "./moysklad.client.js";
import {
  linkMsCounterpartyAutoTx,
  linkMsCounterpartyTx,
  type MsCounterpartyLinkOutcome,
} from "./ms-counterparty-link.js";

/** Transaction handle type of the Drizzle database (what db.transaction passes). */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Counterparty creations per backfill run — resumable, so runs stay bounded. */
export const BACKFILL_CREATE_LIMIT_DEFAULT = 2000;
/** Stop creating after this many consecutive API failures (MoySklad outage). */
const BACKFILL_MAX_CONSECUTIVE_ERRORS = 10;

/** Outbox event type: a freshly registered member must appear in MoySklad (ADR 0014). */
export const MEMBER_MOYSKLAD_SYNC_EVENT = "member.sync_moysklad";

/** A type alias (not interface) so outbox's Record payload casts to it. */
export type MemberMoyskladSyncPayload = {
  memberId: string;
  tenantId: string;
};

/**
 * Enqueues the MoySklad counterparty push inside the member write transaction
 * (ADR 0014): creation and a Telegram relink of an unlinked legacy member use
 * the same event. Active duplicates collapse to one row; delivery picks the
 * current member and tenant up from the DB, so the payload carries ids only.
 */
export async function enqueueCounterpartySync(
  tx: Tx,
  memberId: string,
  tenantId: string,
): Promise<void> {
  // Drizzle query builders are lazy — the await is what runs the insert.
  await tx
    .insert(outboxEvents)
    .values({
      eventType: MEMBER_MOYSKLAD_SYNC_EVENT,
      payload: { memberId, tenantId } satisfies MemberMoyskladSyncPayload,
      dedupeKey: `${MEMBER_MOYSKLAD_SYNC_EVENT}:${tenantId}:${memberId}`,
    })
    .onConflictDoNothing({
      target: outboxEvents.dedupeKey,
      where: sql`${outboxEvents.dedupeKey} is not null and ${outboxEvents.status} in ('pending', 'processing', 'failed')`,
    });
}

/**
 * Retryable link conflict: the counterparty is owned by ANOTHER member.
 * Throwing keeps the outbox event alive (retries, then a loud failed state)
 * instead of closing it as sent while the member stays unlinked.
 */
export class MsCounterpartyLinkConflictError extends Error {
  constructor(memberId: string, msCounterpartyId: string) {
    super(
      `member ${memberId}: counterparty ${msCounterpartyId} already belongs to another member — manual resolution needed`,
    );
    this.name = "MsCounterpartyLinkConflictError";
  }
}

/** Explicit duplicate failure — never pick an arbitrary row. */
function duplicateCounterpartiesError(
  phone: string,
  matches: { id: string }[],
): Error {
  const ids = matches.map((row) => row.id).join(", ");
  return new Error(
    `MoySklad duplicate counterparties for ${phone} (${ids}) — manual resolution needed`,
  );
}

/**
 * "Фамилия Имя" for MoySklad's required name field. Unnamed members surface
 * as their loyalty card number ("Карта №1072692"), not the bare phone —
 * cashiers read the card, the phone looked like the customer was "renamed
 * into a number" (incident 2026-12-24).
 */
function counterpartyName(member: {
  lastName: string | null;
  firstName: string | null;
  phone: string;
  cardNumber?: number | null;
}): string {
  const name = [member.lastName, member.firstName]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(" ")
    .trim();
  if (name) return name;
  return member.cardNumber != null
    ? `Карта №${member.cardNumber}`
    : member.phone;
}

/**
 * Loya → MoySklad direction (ADR 0014): every member registered in Loya
 * becomes a counterparty in the network's MoySklad account, so the cashier
 * can sell to them there and the sale document later resolves back to the
 * member (the accrual bridge keys on msCounterpartyId). Balances are never
 * written back — Loya stays the single source of truth for points (ADR 0008).
 *
 * Delivery is the transactional outbox: search by phone first (a counterparty
 * may already exist, e.g. staff-created), link it, otherwise create one with
 * the account's bonus-program flag. Idempotent under retries: everything is
 * re-checked before writing, and the final link only lands when the member
 * has no msCounterpartyId yet.
 */
@Injectable()
export class MoyskladCounterpartySyncService {
  private readonly logger = new Logger(MoyskladCounterpartySyncService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.outbox.registerHandler(MEMBER_MOYSKLAD_SYNC_EVENT, (payload) =>
      this.syncMember(payload as MemberMoyskladSyncPayload),
    );
  }

  /** Outbox delivery: register one member as a MoySklad counterparty. */
  async syncMember(payload: MemberMoyskladSyncPayload): Promise<void> {
    const [row] = await this.db
      .select({ member: members, slug: tenants.slug })
      .from(members)
      .innerJoin(tenants, eq(tenants.id, members.tenantId))
      .where(and(eq(members.id, payload.memberId), eq(members.tenantId, payload.tenantId)))
      .limit(1);
    if (!row) return; // member or tenant disappeared — nothing to push
    const { member, slug } = row;
    // Anonymized members (ADR 0025) have no personal data left: a queued
    // event must close without pushing a half-empty counterparty.
    if (member.phone === null || member.anonymizedAt) {
      this.logger.warn(`member ${member.id}: anonymized, MoySklad push skipped`);
      return;
    }

    const refs = (member.externalRefs ?? {}) as Record<string, unknown>;
    if (refs.msCounterpartyId) return;
    // MoySklad intake already created this member with the link in hand.
    if (member.source === "import_moysklad") return;
    // No token — a persistent account condition, not a transient failure:
    // close the event (the backfill links the base once a token appears).
    if (!hasMoyskladToken(slug)) {
      this.logger.warn(`member ${member.id}: no MoySklad token for ${slug}, push skipped`);
      return;
    }

    const counterparty = await this.ensureCounterparty(slug, member.phone, {
      lastName: member.lastName,
      firstName: member.firstName,
      cardNumber: member.cardNumber,
    });
    const outcome = await this.linkMember(payload.tenantId, member.id, counterparty.id);
    if (outcome === "conflict") {
      // Retryable: the event must not close as sent while the member is
      // unlinked — retries give manual resolution time, then a loud failed.
      throw new MsCounterpartyLinkConflictError(member.id, counterparty.id);
    }
    this.logger.log(
      `member ${member.id} (${member.phone}) → MoySklad counterparty ${counterparty.id}`,
    );
  }

  /**
   * Finds the counterparty by phone or creates one, carrying the account's
   * bonus-program flag (the same marker the intake poller filters on). The
   * full normalized search runs first: MORE THAN ONE match is an explicit
   * failure BEFORE any patch, create or link — never an arbitrary pick.
   */
  private async ensureCounterparty(
    slug: string,
    phone: string,
    name: {
      lastName: string | null;
      firstName: string | null;
      cardNumber?: number | null;
    },
  ): Promise<MsCounterparty> {
    const matches = await this.moysklad.searchAllCounterpartiesByPhone(slug, phone);
    if (matches.length > 1) throw duplicateCounterpartiesError(phone, matches);
    const bonusProgramHref = await this.moysklad.bonusProgramHref(slug);
    const [existing] = matches;
    if (existing) {
      // Staff-created rows usually lack the marker; keep it consistent.
      if (bonusProgramHref && !existing.bonusProgram) {
        await this.moysklad.patchCounterparty(slug, existing.id, {
          bonusProgram: {
            meta: { href: bonusProgramHref, type: "bonusprogram", mediaType: "application/json" },
          },
        });
      }
      return existing;
    }
    return this.moysklad
      .createCounterparty(slug, {
        name: counterpartyName({ ...name, phone }),
        phone,
        bonusProgramHref,
      })
      .catch((error: unknown) => {
        if (error instanceof MoyskladCounterpartyConflictError) {
          return this.recoverFromCreateConflict(slug, phone, error);
        }
        throw error;
      });
  }

  /**
   * HTTP 412 recovery: the create collided with a counterparty MoySklad
   * already keeps (typically a race — the row appeared between our search
   * and create). Re-search by normalized digits and link ONLY a unique
   * match; duplicates and zero matches stay explicit failures — the outbox
   * event fails with a readable lastError for manual resolution instead of
   * silently picking an arbitrary row.
   */
  private async recoverFromCreateConflict(
    slug: string,
    phone: string,
    cause: MoyskladCounterpartyConflictError,
  ): Promise<MsCounterparty> {
    const matches = await this.moysklad.searchAllCounterpartiesByPhone(slug, phone);
    if (matches.length === 0) throw cause;
    if (matches.length > 1) throw duplicateCounterpartiesError(phone, matches);
    const [match] = matches;
    this.logger.warn(
      `create 412 for ${slug} ${phone}: recovered by linking existing counterparty ${match.id}`,
    );
    // Same consistency as the pre-found path: carry the bonus-program flag.
    const bonusProgramHref = await this.moysklad.bonusProgramHref(slug);
    if (bonusProgramHref && !match.bonusProgram) {
      await this.moysklad.patchCounterparty(slug, match.id, {
        bonusProgram: {
          meta: { href: bonusProgramHref, type: "bonusprogram", mediaType: "application/json" },
        },
      });
    }
    return match;
  }

  /**
   * Writes the link into externalRefs, keeping the other keys (teyca*).
   * Goes through the shared advisory lock (ms-counterparty-link.ts) so the
   * push serializes with the webhook intake and the backfill: a counterparty
   * already owned by ANOTHER member is a conflict — never an overwrite.
   */
  private async linkMember(
    tenantId: string,
    memberId: string,
    msCounterpartyId: string,
  ): Promise<MsCounterpartyLinkOutcome> {
    const outcome = await this.db.transaction((tx) =>
      linkMsCounterpartyTx(tx, tenantId, memberId, msCounterpartyId),
    );
    if (outcome === "conflict") {
      this.logger.warn(
        `member ${memberId}: counterparty ${msCounterpartyId} already belongs to another member — manual resolution needed`,
      );
    } else if (outcome === "already_linked") {
      this.logger.debug(`member ${memberId}: msCounterpartyId already linked by another writer`);
    }
    return outcome;
  }

  /* ---------------------------------------------------------------- */
  /* Backfill: link the existing base (ADR 0014, ADR 0013 step 3)      */
  /* ---------------------------------------------------------------- */

  /**
   * Links members that have no msCounterpartyId yet — the prerequisite for
   * poller accruals on an existing base (first of all ProHook's ~72k members
   * before the Teyca cutover). Phase 1 matches the account's existing
   * counterparties by normalized phone digits; phase 2 registers the rest,
   * bounded per run so a big base is walked in several admin-triggered runs.
   * Safe to re-run at any time: linking only fills absent refs.
   */
  async backfillLink(
    tenant: { id: string; slug: string },
    options: { dryRun?: boolean; limit?: number } = {},
  ): Promise<BackfillLinkReport> {
    const dryRun = options.dryRun ?? true;
    const createLimit = options.limit ?? BACKFILL_CREATE_LIMIT_DEFAULT;

    const pendingRows = await this.db
      .select({
        id: members.id,
        phone: members.phone,
        lastName: members.lastName,
        firstName: members.firstName,
        cardNumber: members.cardNumber,
      })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenant.id),
          sql`${members.externalRefs}->>'msCounterpartyId' is null`,
        ),
      );
    // Anonymized members (ADR 0025) carry no phone and are never backfill
    // targets: they cannot match or create counterparties.
    const pending = pendingRows.filter(
      (row): row is typeof row & { phone: string } => row.phone !== null,
    );

    const report: BackfillLinkReport = {
      slug: tenant.slug,
      dryRun,
      membersWithoutLink: pending.length,
      linked: 0,
      created: 0,
      duplicatePhones: 0,
      dedupPrimary: 0,
      dedupAliases: 0,
      createLimitReached: false,
      remainingWithoutLink: pending.length,
      errors: 0,
      errorSamples: [],
    };
    if (pending.length === 0) return report;

    // Phase 1 — match the account's existing counterparties (normalized
    // digits on both sides; staff-entered formatted numbers match here even
    // when the exact-phone search filter could not find them).
    const byPhone = new Map<string, Set<string>>();
    const createdById = new Map<string, string>();
    const pendingPhones = new Set(pending.map((row) => row.phone));
    for await (const row of this.moysklad.counterparties(tenant.slug)) {
      const digits = counterpartyPhoneDigits(row);
      if (digits && pendingPhones.has(digits)) {
        const matches = byPhone.get(digits) ?? new Set<string>();
        matches.add(row.msCounterpartyId);
        byPhone.set(digits, matches);
        const created = (row.raw as { created?: unknown } | undefined)?.created;
        createdById.set(
          row.msCounterpartyId,
          typeof created === "string" ? created : "",
        );
      }
    }
    // Duplicate phone matches (the касса search historically created several
    // rows per person): resolved deterministically, not "manual" — see
    // phase 1.5. Newest row first so the fresh (integration-created, bonus-
    // flagged) counterparty tends to become the primary.
    const newestFirst = (a: string, b: string): number =>
      (createdById.get(b) ?? "").localeCompare(createdById.get(a) ?? "") ||
      a.localeCompare(b);
    const duplicateRows: {
      row: (typeof pending)[number];
      ids: string[];
    }[] = [];
    for (const row of pending) {
      const matches = byPhone.get(row.phone);
      if (!matches || matches.size < 2) continue;
      report.duplicatePhones += 1;
      duplicateRows.push({ row, ids: [...matches].sort(newestFirst) });
    }
    const matched = pending.filter((row) => byPhone.get(row.phone)?.size === 1);
    report.linked = matched.length;
    if (dryRun) {
      for (const row of matched) {
        const msId = [...(byPhone.get(row.phone) as Set<string>)][0];
        const [owner] = await this.db
          .select({ id: members.id })
          .from(members)
          .where(
            and(
              eq(members.tenantId, tenant.id),
              sql`${members.externalRefs}->>'msCounterpartyId' = ${msId}`,
            ),
          )
          .limit(1);
        if (!owner || owner.id === row.id) continue;
        report.linked -= 1;
        report.errors += 1;
        const message = `${row.phone}: контрагент ${msId} уже привязан к другому участнику`;
        if (report.errorSamples.length < 20) report.errorSamples.push(message);
        this.logger.warn(`backfill ${tenant.slug}: ${message}`);
      }
    }
    if (!dryRun) {
      // One small transaction per link: each takes the shared advisory lock
      // (released at commit), so a big run never pressures the lock table
      // (max_locks_per_transaction) and every write re-checks ownership —
      // a counterparty already linked to ANOTHER member is a conflict, not
      // an overwrite.
      for (const row of matched) {
        const msId = [...(byPhone.get(row.phone) as Set<string>)][0];
        const outcome = await this.db.transaction((tx) =>
          linkMsCounterpartyTx(tx, tenant.id, row.id, msId),
        );
        if (outcome === "conflict") {
          report.linked -= 1;
          report.errors += 1;
          const message = `${row.phone}: контрагент ${msId} уже привязан к другому участнику`;
          if (report.errorSamples.length < 20) report.errorSamples.push(message);
          this.logger.warn(`backfill ${tenant.slug}: ${message}`);
        }
      }
    }

    // Phase 1.5 — duplicate phone matches, resolved by the auto-link
    // (ms-counterparty-link.ts): it never steals, so walking every
    // duplicate id deterministically lands the first free id as the
    // member's primary, free extras join the member's aliases, and ids
    // owned by OTHER members stay where they are — those (a real
    // two-members-one-phone merge) remain the only honest error here.
    for (const { row, ids } of duplicateRows) {
      if (dryRun) continue;
      let primary = false;
      let aliased = 0;
      for (const msId of ids) {
        const outcome = await this.db.transaction((tx) =>
          linkMsCounterpartyAutoTx(tx, tenant.id, row.id, msId),
        );
        if (outcome === "linked") primary = true;
        else if (outcome === "aliased") aliased += 1;
      }
      if (primary) {
        report.linked += 1;
        report.dedupPrimary += 1;
        report.dedupAliases += aliased;
        this.logger.log(
          `backfill ${tenant.slug}: ${row.phone} dedup → primary + ${aliased} alias(es)`,
        );
      } else {
        report.errors += 1;
        const message = duplicateCounterpartiesError(row.phone, ids.map((id) => ({ id }))).message;
        if (report.errorSamples.length < 20) report.errorSamples.push(message);
        this.logger.warn(`backfill ${tenant.slug}: ${message}`);
      }
    }

    // Phase 2 — register the rest as new counterparties (bounded per run).
    const toCreate = pending.filter((row) => !byPhone.has(row.phone));
    report.createLimitReached = toCreate.length > createLimit;
    const planned = Math.min(toCreate.length, createLimit);
    if (dryRun) {
      report.created = planned;
      report.remainingWithoutLink = pending.length - report.linked - planned;
      return report;
    }
    const bonusProgramHref = await this.moysklad.bonusProgramHref(tenant.slug);
    let consecutiveErrors = 0;
    for (const row of toCreate.slice(0, planned)) {
      try {
        const created = await this.moysklad.createCounterparty(tenant.slug, {
          name: counterpartyName(row),
          phone: row.phone,
          bonusProgramHref,
        });
        const outcome = await this.linkMember(tenant.id, row.id, created.id);
        consecutiveErrors = 0;
        if (outcome === "conflict") {
          // The counterparty exists in MoySklad but the link was refused:
          // the member stays unlinked, so it must NOT count as created —
          // otherwise remainingWithoutLink would silently drop it.
          report.errors += 1;
          const message = `${row.phone}: контрагент ${created.id} уже привязан к другому участнику`;
          if (report.errorSamples.length < 20) report.errorSamples.push(message);
          this.logger.warn(`backfill ${tenant.slug}: ${message}`);
        } else {
          report.created += 1;
        }
      } catch (error) {
        report.errors += 1;
        consecutiveErrors += 1;
        const message = error instanceof Error ? error.message : "unknown";
        if (report.errorSamples.length < 20) report.errorSamples.push(`${row.phone}: ${message}`);
        this.logger.warn(`backfill ${tenant.slug} ${row.phone}: ${message}`);
        if (consecutiveErrors >= BACKFILL_MAX_CONSECUTIVE_ERRORS) {
          this.logger.error(
            `backfill ${tenant.slug}: ${consecutiveErrors} consecutive MoySklad failures, stopping the run`,
          );
          break;
        }
      }
    }
    report.remainingWithoutLink = pending.length - report.linked - report.created;
    return report;
  }
}

export interface BackfillLinkReport {
  slug: string;
  dryRun: boolean;
  /** Members the run found without msCounterpartyId. */
  membersWithoutLink: number;
  /** Linked to counterparties that already existed in MoySklad. */
  linked: number;
  /** Created (or, on dryRun, planned) counterparties. */
  created: number;
  /** Members whose phone matched SEVERAL MoySklad counterparties. */
  duplicatePhones: number;
  /** Of those: members that got a primary counterparty via the auto-link. */
  dedupPrimary: number;
  /** Extra duplicate ids recorded as the member's aliases. */
  dedupAliases: number;
  createLimitReached: boolean;
  /** What is left after this run — re-run to continue. */
  remainingWithoutLink: number;
  errors: number;
  errorSamples: string[];
}
