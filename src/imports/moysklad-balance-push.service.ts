import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { and, eq, isNull, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { accounts, ledgerEntries, members, systemSettings, tenants } from "../database/schema.js";
import { MoySkladClient } from "./moysklad.client.js";

export interface BalancePushTenantReport {
  slug: string;
  /** "initial" (first full pass, balance > 0) or "delta" (ledger activity since the mark). */
  mode: "initial" | "delta";
  pushed: number;
  /** True when the initial walk finished and delta mode starts next pass. */
  initialDone?: boolean;
  /** The persisted watermark after this run (ISO), null when unchanged. */
  mark: string | null;
  /** Present when the tenant was not pushed. */
  skippedReason?: string;
}

export interface BalancePushReport {
  ranAt: string;
  tenants: BalancePushTenantReport[];
}

/**
 * Push-walk state persisted per network: the initial phase fills the whole
 * existing base (resumable through the balance/id cursor), the delta phase
 * follows ledger activity from `since` on. Lives in system_settings and
 * survives restarts and aborted passes.
 */
interface PushState {
  phase: "initial" | "delta";
  /** Initial-phase resume cursor: the last pushed (balance, id) pair, DESC. */
  cursorBalance?: number;
  cursorId?: string;
  /** Delta-phase watermark (ISO instant of the last covered ledger entry). */
  since?: string;
}

/** PUTs per scheduled pass during the initial walk (rows are ~150 ms each). */
const INITIAL_BUDGET_DEFAULT = 2000;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const STATE_KEY_PREFIX = "moysklad_balance_push:";

/**
 * Networks the balance push serves: MOYSKLAD_BALANCE_PUSH_TENANTS, slugs
 * comma-separated. EMPTY MEANS THE PUSH IS OFF — the push overwrites
 * counterparty.bonusPoints in MoySklad with Loya balances, so it must be
 * switched on deliberately per network (ADR 0026: Loya stays the source of
 * truth; MoySklad only DISPLAYS the balance to the cashier; the account's
 * bonus program must not auto-earn its own points, otherwise the display
 * oscillates between pushes).
 */
export function balancePushTenants(): string[] {
  return (process.env.MOYSKLAD_BALANCE_PUSH_TENANTS ?? "")
    .split(",")
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean);
}

function initialBudget(): number {
  const raw = Number(process.env.MOYSKLAD_BALANCE_PUSH_BUDGET);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : INITIAL_BUDGET_DEFAULT;
}

/** Display surface: "name" (counterparty name suffix — works) or the dead "bonuspoints". */
export function displayMode(): "name" | "bonuspoints" {
  return process.env.MOYSKLAD_BALANCE_PUSH_MODE?.trim().toLowerCase() === "bonuspoints"
    ? "bonuspoints"
    : "name";
}

const NAME_SUFFIX = /\s*·\s*\d+\s*б\.\s*$/u;

/**
 * Strips the balance suffix («Иванов Иван · 745 б.» → «Иванов Иван») from a
 * counterparty name, whatever form a previous pass left there. The suffix is
 * always ours — the remainder is the accounting name Loya never touches.
 */
export function stripBalanceSuffix(name: string): string {
  return name.replace(NAME_SUFFIX, "").trimEnd();
}

/**
 * Push-based balance mirror (Лоя → МойСклад, ADR 0026): the cashier enters
 * the customer in the МойСклад касса and sees the Loya balance there — the
 * same UX the retired Teyca integration provided. MoySklad has no bulk
 * counterparty update (verified live), so rows go one by one with a small
 * worker pool; every value is the member's CURRENT balance, which makes the
 * whole walk idempotent — an aborted pass resumes where it stopped and
 * boundary overlaps rewrite the same numbers.
 *
 * Initial phase walks the base ORDER BY balance DESC (the customers cashiers
 * actually look up appear within the first passes), delta phase follows
 * ledger activity from the persisted watermark.
 */
@Injectable()
export class MoyskladBalancePushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MoyskladBalancePushService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastReport: BalancePushReport | null = null;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
  ) {}

  /** On when MOYSKLAD_BALANCE_PUSH_TENANTS names at least one network. */
  get enabled(): boolean {
    return balancePushTenants().length > 0;
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log(
        "Пуш балансов в МойСклад выключен (MOYSKLAD_BALANCE_PUSH_TENANTS пуст)",
      );
      return;
    }
    const intervalMs =
      Number(process.env.MOYSKLAD_BALANCE_PUSH_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    this.timer = setInterval(() => void this.runScheduled(), intervalMs);
    this.timer.unref?.();
    this.logger.log(
      `Пуш балансов в МойСклад каждые ${Math.round(intervalMs / 1000)} с (сети: ${balancePushTenants().join(", ")})`,
    );
    setTimeout(() => void this.runScheduled(), 20_000).unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Last finished run (for the admin status endpoint). */
  status(): {
    enabled: boolean;
    tenants: string[];
    lastReport: BalancePushReport | null;
    running: boolean;
  } {
    return {
      enabled: this.enabled,
      tenants: balancePushTenants(),
      lastReport: this.lastReport,
      running: this.running,
    };
  }

  /**
   * One push pass over all allowed active networks (or one requested tenant).
   * Shared mutex with the schedule — overlapping walks would just duplicate
   * the same idempotent writes against the shared MoySklad budget.
   */
  async pushOnce(tenantId?: string): Promise<BalancePushReport> {
    if (this.running) {
      throw new ConflictException("Пуш балансов уже выполняется — попробуйте позже");
    }
    this.running = true;
    try {
      const allow = new Set(balancePushTenants());
      const active = (
        await this.db
          .select({ id: tenants.id, slug: tenants.slug })
          .from(tenants)
          .where(eq(tenants.status, "active"))
      ).filter(
        (tenant) =>
          (!tenantId || tenant.id === tenantId) && allow.has(tenant.slug),
      );
      const report: BalancePushReport = { ranAt: new Date().toISOString(), tenants: [] };
      for (const tenant of active) {
        report.tenants.push(await this.pushTenant(tenant));
      }
      const skipped = tenantId
        ? []
        : [...allow].filter(
            (slug) => !report.tenants.some((entry) => entry.slug === slug),
          );
      for (const slug of skipped) {
        report.tenants.push({ slug, mode: "delta", pushed: 0, mark: null, skippedReason: "tenant not active" });
      }
      this.lastReport = report;
      return report;
    } finally {
      this.running = false;
    }
  }

  private async runScheduled(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const slotStart = Date.now();
      let report = await this.onePass();
      // Initial fill: chain passes back-to-back (≤ 30 min per slot) — at the
      // plain 5-min cadence filling a 38k-member base would drag for hours.
      while (
        report.tenants.some(
          (t) => t.mode === "initial" && !t.initialDone && !t.skippedReason,
        ) &&
        Date.now() - slotStart < 30 * 60_000
      ) {
        report = await this.onePass();
      }
      this.lastReport = report;
      const summary = report.tenants
        .map((t) => `${t.slug}: ${t.pushed} (${t.mode})`)
        .join("; ");
      this.logger.log(`Пуш балансов завершён: ${summary}`);
    } catch (error) {
      this.logger.warn(
        `Пуш балансов упал: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One pass over the allowlisted active networks (no chaining). */
  private async onePass(): Promise<BalancePushReport> {
    const report: BalancePushReport = { ranAt: new Date().toISOString(), tenants: [] };
    const allow = new Set(balancePushTenants());
    const active = (
      await this.db
        .select({ id: tenants.id, slug: tenants.slug })
        .from(tenants)
        .where(eq(tenants.status, "active"))
    ).filter((tenant) => allow.has(tenant.slug));
    for (const tenant of active) {
      report.tenants.push(await this.pushTenant(tenant));
    }
    return report;
  }

  /**
   * Sequential PUTs — concurrent fetches to MoySklad hang on this host
   * (observed 16.12.2026: 3-8 parallel undici requests never resolve while
   * sequential curl/fetch succeed at ~200-330 ms; the outbox worker and the
   * poller are sequential for the same reason). Deltas are tens of rows, the
   * initial fill was done by a one-off curl-based backfill.
   */
  private async putAll(
    slug: string,
    rows: { msId: string; balance: number }[],
  ): Promise<number> {
    let pushed = 0;
    for (const row of rows) {
      if (displayMode() === "name") {
        // The suffix rides on the MoySklad-side name, so read the CURRENT
        // name first — Loya never overwrites the accounting name itself.
        const counterparty = await this.moysklad.counterpartyById(slug, row.msId);
        if (!counterparty) continue; // row vanished in MoySklad — nothing to rename
        const base = stripBalanceSuffix(counterparty.name ?? "");
        const name = row.balance > 0 ? `${base} · ${row.balance} б.` : base;
        await this.moysklad.updateCounterpartyName(slug, row.msId, name);
      } else {
        // bonusPoints mode: known dead end (MoySklad ignores the field),
        // kept only for the record — see ADR 0026.
        await this.moysklad.updateCounterpartyBalance(slug, row.msId, row.balance);
      }
      pushed += 1;
    }
    return pushed;
  }

  private async pushTenant(tenant: { id: string; slug: string }): Promise<BalancePushTenantReport> {
    const state = (await this.loadState(tenant.slug)) ?? { phase: "initial" as const };
    const runStart = new Date();

    if (state.phase === "initial") {
      const budget = initialBudget();
      // Resumable walk of the existing base, biggest balances first: cashiers
      // meet the members that matter within the first passes. The (balance,
      // id) row comparison resumes the DESC ordering exactly.
      const cursorWhere =
        state.cursorBalance !== undefined && state.cursorId !== undefined
          ? sql`(${accounts.balancePoints}, ${members.id}) < (${state.cursorBalance}, ${state.cursorId})`
          : sql`true`;
      const rows = await this.db
        .select({
          msId: sql<string>`${members.externalRefs}->>'msCounterpartyId'`,
          balance: accounts.balancePoints,
          memberId: members.id,
        })
        .from(members)
        .innerJoin(accounts, eq(accounts.memberId, members.id))
        .where(
          and(
            eq(members.tenantId, tenant.id),
            isNull(members.anonymizedAt),
            sql`${members.externalRefs}->>'msCounterpartyId' is not null`,
            sql`${accounts.balancePoints} > 0`,
            cursorWhere,
          ),
        )
        .orderBy(sql`${accounts.balancePoints} desc, ${members.id} desc`)
        .limit(budget);

      const pushed = await this.putAll(
        tenant.slug,
        rows.map((row) => ({ msId: row.msId, balance: row.balance })),
      );

      if (rows.length < budget) {
        // The walk exhausted the base — deltas take over from now.
        const nextState: PushState = { phase: "delta", since: runStart.toISOString() };
        await this.saveState(tenant.slug, nextState);
        return {
          slug: tenant.slug,
          mode: "initial",
          pushed,
          initialDone: true,
          mark: nextState.since!,
        };
      }
      const last = rows[rows.length - 1]!;
      await this.saveState(tenant.slug, {
        phase: "initial",
        cursorBalance: last.balance,
        cursorId: last.memberId,
      });
      return { slug: tenant.slug, mode: "initial", pushed, mark: null };
    }

    // Delta phase: every member whose account saw ledger activity since the
    // watermark gets its CURRENT balance pushed (zeros included — a customer
    // who spent down to zero must show zero at the касса).
    const sinceIso = state.since ?? runStart.toISOString();
    const rows = await this.db
      .select({
        msId: sql<string>`${members.externalRefs}->>'msCounterpartyId'`,
        balance: accounts.balancePoints,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(members.tenantId, tenant.id),
          isNull(members.anonymizedAt),
          sql`${members.externalRefs}->>'msCounterpartyId' is not null`,
          sql`exists (
               select 1 from ${ledgerEntries} le
               where le.account_id = ${accounts.id}
                 and le.created_at >= ${sinceIso}::timestamptz
             )`,
        ),
      );

    const pushed = await this.putAll(
      tenant.slug,
      rows.map((row) => ({ msId: row.msId, balance: row.balance })),
    );

    // The watermark advances to the newest ledger entry the window covered —
    // entries committed mid-run (after the select) land in the next window.
    const [maxRow] = await this.db
      .select({ maxTs: sql<string | null>`max(${ledgerEntries.createdAt})` })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.tenantId, tenant.id),
          sql`${ledgerEntries.createdAt} >= ${sinceIso}::timestamptz`,
        ),
      );
    const parsed =
      maxRow?.maxTs !== undefined && maxRow.maxTs !== null
        ? new Date(maxRow.maxTs)
        : null;
    const markToSave =
      parsed !== null && !Number.isNaN(parsed.getTime())
        ? parsed.toISOString()
        : sinceIso;
    if (markToSave !== sinceIso) {
      await this.saveState(tenant.slug, { phase: "delta", since: markToSave });
    }
    await this.warnUnlinkedWithBalance(tenant.id, tenant.slug);
    return { slug: tenant.slug, mode: "delta", pushed, mark: markToSave };
  }

  /**
   * Members with a positive balance but no primary MoySklad link never get a
   * suffix — at the касса that reads as «пропавшие баллы» (2026-12-18 sweep).
   * The push cannot fix them (no counterparty to rename), so surface them
   * loudly instead of skipping silently.
   */
  private async warnUnlinkedWithBalance(tenantId: string, slug: string): Promise<void> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(members.tenantId, tenantId),
          isNull(members.anonymizedAt),
          sql`${members.externalRefs}->>'msCounterpartyId' is null`,
          sql`${accounts.balancePoints} > 0`,
        ),
      );
    if (row && row.count > 0) {
      this.logger.warn(
        `Пуш балансов ${slug}: ${row.count} участник(ов) с балансом без связи с МойСклад — касса не покажет им суффикс`,
      );
    }
  }

  /** Persisted walk state (system_settings), null before the first run. */
  private async loadState(slug: string): Promise<PushState | null> {
    const [row] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, STATE_KEY_PREFIX + slug))
      .limit(1);
    const value = row?.value as { phase?: unknown } | undefined;
    return value?.phase === "initial" || value?.phase === "delta"
      ? (value as unknown as PushState)
      : null;
  }

  private async saveState(slug: string, state: PushState): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({
        key: STATE_KEY_PREFIX + slug,
        value: state,
        description:
          "Состояние пуша балансов в МойСклад (ADR 0026): фаза initial/delta, курсор initial-прогона, водяной знак дельты",
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: state, updatedAt: new Date() },
      });
  }
}
