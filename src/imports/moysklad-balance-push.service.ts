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
  /** "initial" (full first pass, balance > 0) or "delta" (ledger activity since the mark). */
  mode: "initial" | "delta";
  pushed: number;
  batches: number;
  /** The persisted watermark after this run (ISO), null when unchanged. */
  mark: string | null;
  /** Present when the tenant was not pushed. */
  skippedReason?: string;
}

export interface BalancePushReport {
  ranAt: string;
  tenants: BalancePushTenantReport[];
}

/** Counterparty rows per bulk PUT — well under MoySklad's 1000 limit. */
const CHUNK = 500;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const MARK_KEY_PREFIX = "moysklad_balance_push:";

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

/**
 * Push-based balance mirror (Лоя → МойСклад, ADR 0026): the cashier enters
 * the customer in the МойСклад касса and sees the Loya balance there — the
 * same UX the retired Teyca integration provided. Runs on a schedule per
 * allowed network: members whose account moved since the previous run (or,
 * on the first run, every linked member with a positive balance) get their
 * current Loya balance written to counterparty.bonusPoints in bulk PUTs.
 * Pushes are idempotent — the value is the current balance, and repeating a
 * boundary window only rewrites the same number.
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
   * Shared mutex with the schedule — overlapping runs would just duplicate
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
        report.tenants.push({ slug, mode: "delta", pushed: 0, batches: 0, mark: null, skippedReason: "tenant not active" });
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

  private async pushTenant(tenant: { id: string; slug: string }): Promise<BalancePushTenantReport> {
    const mark = await this.loadMark(tenant.slug);
    const initial = mark === null;
    const sinceIso = initial ? null : mark;
    const runStart = new Date();

    // Delta set: linked, not anonymized members whose account saw ledger
    // activity since the previous run (initial run: every linked member with
    // a positive balance — zeros carry no information for the cashier).
    // balance is read as of NOW: a member in the window always gets its
    // current value, so boundary overlaps are self-healing. The mark binds as
    // an ISO string with an explicit cast — a Date parameter would serialize
    // into the locale toString() postgres.js cannot parse back (timestamptz).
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
          sinceIso === null
            ? sql`${accounts.balancePoints} > 0`
            : sql`exists (
                 select 1 from ${ledgerEntries} le
                 where le.account_id = ${accounts.id}
                   and le.created_at >= ${sinceIso}::timestamptz
               )`,
        ),
      );

    let pushed = 0;
    let batches = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows
        .slice(i, i + CHUNK)
        .map((row) => ({ id: row.msId, bonusPoints: row.balance }));
      pushed += await this.moysklad.updateCounterpartiesBatch(tenant.slug, chunk);
      batches += 1;
    }

    // Watermark: an initial run covers the whole existing base — deltas start
    // from now; a delta run re-includes every member touched since the last
    // mark, so advancing to the max ledger timestamp in the window (inclusive
    // next time) only re-pushes the same current values.
    let markToSave: string | null;
    if (initial) {
      markToSave = runStart.toISOString();
    } else {
      // The watermark advances to the newest ledger entry the window covered
      // (a separate aggregate — the delta query above has ledger_entries only
      // inside its EXISTS subquery). Null rows render in the session timezone
      // — normalize to ISO so the mark round-trips through new Date().
      const [maxRow] = await this.db
        .select({ maxTs: sql<string | null>`max(${ledgerEntries.createdAt})` })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.tenantId, tenant.id),
            sinceIso !== null
              ? sql`${ledgerEntries.createdAt} >= ${sinceIso}::timestamptz`
              : sql`true`,
          ),
        );
      const parsed = maxRow?.maxTs !== undefined && maxRow.maxTs !== null
        ? new Date(maxRow.maxTs)
        : null;
      markToSave =
        parsed !== null && !Number.isNaN(parsed.getTime())
          ? parsed.toISOString()
          : mark;
    }
    if (markToSave !== mark) await this.saveMark(tenant.slug, markToSave);

    return { slug: tenant.slug, mode: initial ? "initial" : "delta", pushed, batches, mark: markToSave };
  }

  /** Persisted watermark (ISO instant of the last covered ledger entry). */
  private async loadMark(slug: string): Promise<string | null> {
    const [row] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, MARK_KEY_PREFIX + slug))
      .limit(1);
    const since = (row?.value as { since?: unknown } | undefined)?.since;
    return typeof since === "string" && since.length > 0 ? since : null;
  }

  private async saveMark(slug: string, sinceIso: string): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({
        key: MARK_KEY_PREFIX + slug,
        value: { since: sinceIso },
        description: "Водяной знак пуша балансов в МойСклад (ADR 0026) — проводки с этого момента попадают в следующий проход",
      })
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: { since: sinceIso }, updatedAt: new Date() },
      });
  }
}
