import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { normalizePhone } from "../../common/phone.js";
import { DB, type Db } from "../../database/database.module.js";
import { accounts, members, systemSettings, tenants } from "../../database/schema.js";
import { nextCardNumber } from "../../members/card-number.js";
import { LedgerService } from "../../ledger/ledger.service.js";
import { isUniqueViolation } from "../../common/pg-errors.js";
import { enqueueCounterpartySync } from "../../imports/moysklad-counterparty-sync.service.js";
import { TeycaClient, type TeycaPass } from "./teyca.client.js";

export interface TeycaSyncReport {
  ranAt: string;
  durationMs: number;
  passes: number;
  membersCreated: number;
  openingGiven: number;
  adjusted: number;
  reconciled: number;
  unchanged: number;
  skippedPhone: number;
  errors: number;
  errorSamples: string[];
}

/** system_settings key holding the last sync report for cutover readiness. */
export const TEYCA_LAST_SYNC_KEY = "teyca:lastSyncReport";

const DEFAULT_INTERVAL_MS = 12 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000;
const PAGE_SIZE = 100;
/** Вежливая пауза между страницами API (795 страниц на полный проход). */
const PAGE_DELAY_MS = 150;

function boolEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return undefined;
  return ["1", "true", "yes", "on"].includes(value);
}

/**
 * Teyca → Loya mirror sync (ADR 0013): until the cutover Teyca remains the
 * system of record for ProHook, so the syncer walks the full pass list via
 * the API, registers unknown clients as members and keeps Loya balances in
 * step through idempotent ledger adjustments. At the cutover the sync is
 * switched off (TEYCA_SYNC_ENABLED=false) and Loya becomes the system of
 * record; nothing was ever written back to Teyca.
 *
 * Один телефон может держать НЕСКОЛЬКО карт Тейки — баланс участника равен
 * СУММЕ балансов его карт. Зеркало — externalRefs.teycaBalances
 * ({teycaUserId: bonus}); конец прохода сверяет Σ зеркала с балансом счёта
 * и подтягивает расхождения (страховка от повторов коррекций).
 */
@Injectable()
export class TeycaSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TeycaSyncService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly teyca: TeycaClient,
    private readonly ledger: LedgerService,
  ) {}

  get enabled(): boolean {
    const flag = boolEnv("TEYCA_SYNC_ENABLED");
    return flag ?? process.env.NODE_ENV === "production";
  }

  /** API-ключ Тейки задан (сеть вообще переносится через зеркало). */
  get configured(): boolean {
    return this.teyca.configured;
  }

  onModuleInit(): void {
    if (!this.enabled || !this.teyca.configured) {
      this.logger.log("Синхронизация Тейки выключена (TEYCA_SYNC_ENABLED / ключ не задан)");
      return;
    }
    const intervalMs = Number(process.env.TEYCA_SYNC_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    this.timer = setInterval(() => void this.runScheduled(), intervalMs);
    this.timer.unref?.();
    this.logger.log(`Синхронизация Тейки каждые ${Math.round(intervalMs / 3_600_000)} ч`);
    setTimeout(() => void this.runScheduled(), FIRST_RUN_DELAY_MS).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async runScheduled(): Promise<void> {
    try {
      const report = await this.syncAll();
      this.logger.log(
        `Синхронизация Тейки: карт ${report.passes}, новых участников ${report.membersCreated}, коррекций ${report.adjusted}, сверено ${report.reconciled}, ошибок ${report.errors}`,
      );
    } catch (error) {
      this.logger.warn(
        `Синхронизация Тейки упала: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Полный проход по всем картам Тейки. Ручной запуск — тот же мьютекс.
   * Отчёт каждого прохода сохраняется в system_settings — его читает
   * cutover-readiness, чтобы видеть свежесть зеркала без логов.
   */
  async syncAll(opts?: { maxPasses?: number }): Promise<TeycaSyncReport> {
    const report = await this.doSyncAll(opts);
    await this.saveLastReport(report);
    return report;
  }

  private async doSyncAll(opts?: { maxPasses?: number }): Promise<TeycaSyncReport> {
    if (this.running) {
      throw new ConflictException("Синхронизация Тейки уже выполняется — попробуйте позже");
    }
    if (!this.teyca.configured) {
      throw new ConflictException("Teyca API key is not configured");
    }
    this.running = true;
    const startedAt = Date.now();
    const report: TeycaSyncReport = {
      ranAt: new Date().toISOString(),
      durationMs: 0,
      passes: 0,
      membersCreated: 0,
      openingGiven: 0,
      adjusted: 0,
      reconciled: 0,
      unchanged: 0,
      skippedPhone: 0,
      errors: 0,
      errorSamples: [],
    };
    try {
      const tenant = await this.mustTenant(process.env.TEYCA_SYNC_TENANT?.trim() || "prohook");
      let offset = 0;
      let size = Number.MAX_SAFE_INTEGER;
      while (offset < size) {
        const page = await this.teyca.passesPage(PAGE_SIZE, offset);
        size = page.size;
        for (const pass of page.passes) {
          if (opts?.maxPasses !== undefined && report.passes >= opts.maxPasses) {
            return this.finish(report, startedAt);
          }
          report.passes += 1;
          try {
            await this.syncPass(tenant, pass, report);
          } catch (error) {
            report.errors += 1;
            const message = error instanceof Error ? error.message : String(error);
            if (report.errorSamples.length < 10) {
              report.errorSamples.push(`${pass.userId}: ${message}`);
            }
            this.logger.warn(`teyca sync ${pass.userId}: ${message}`);
          }
        }
        offset += page.passes.length;
        if (page.passes.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, PAGE_DELAY_MS));
      }
      await this.reconcileBalances(tenant, report);
      return this.finish(report, startedAt);
    } finally {
      this.running = false;
    }
  }

  private finish(report: TeycaSyncReport, startedAt: number): TeycaSyncReport {
    report.durationMs = Date.now() - startedAt;
    return report;
  }

  /** Готовность к cutover опирается на последний отчёт — пишем его всегда. */
  private async saveLastReport(report: TeycaSyncReport): Promise<void> {
    try {
      await this.db
        .insert(systemSettings)
        .values({
          key: TEYCA_LAST_SYNC_KEY,
          value: report,
          description: "Последний отчёт синхронизации Тейки (ADR 0013)",
        })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: report, updatedAt: new Date() },
        });
    } catch (error) {
      this.logger.warn(
        `teyca sync: отчёт не сохранён: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async syncPass(
    tenant: { id: string; slug: string },
    pass: TeycaPass,
    report: TeycaSyncReport,
  ): Promise<void> {
    let phone: string;
    try {
      phone = normalizePhone(pass.phone);
    } catch {
      report.skippedPhone += 1;
      return;
    }

    const [existing] = await this.db
      .select({ id: members.id, externalRefs: members.externalRefs })
      .from(members)
      .where(and(eq(members.tenantId, tenant.id), eq(members.phone, phone)))
      .limit(1);

    if (!existing) {
      await this.registerMember(tenant, phone, pass, report);
      return;
    }

    const refs = (existing.externalRefs ?? {}) as Record<string, unknown>;
    const balances =
      typeof refs.teycaBalances === "object" && refs.teycaBalances !== null
        ? (refs.teycaBalances as Record<string, number>)
        : this.legacyMirror(refs);
    const prevBonus = balances[pass.userId];

    if (prevBonus === undefined) {
      // Новая карта у существующего участника: прибавляем её баланс.
      // Карта с нулевым балансом добавляется в зеркало без коррекции.
      if (pass.bonus !== 0) {
        await this.ledger.syncAdjustment({
          tenantId: tenant.id,
          accountId: await this.mustAccount(existing.id),
          points: pass.bonus,
          reason: `Синхронизация Тейки: добавлена карта ${pass.userId} (+${pass.bonus})`,
          idempotencyKey: `teyca-new:${pass.userId}`,
        });
        report.adjusted += 1;
      } else {
        report.unchanged += 1;
      }
    } else if (prevBonus !== pass.bonus) {
      const delta = pass.bonus - prevBonus;
      const result = await this.ledger.syncAdjustment({
        tenantId: tenant.id,
        accountId: await this.mustAccount(existing.id),
        points: delta,
        reason: `Синхронизация Тейки: ${delta > 0 ? "начисление" : "списание"} по карте ${pass.userId} (${prevBonus} → ${pass.bonus})`,
        idempotencyKey: `teyca:${pass.userId}:${prevBonus}-${pass.bonus}`,
      });
      if (result.replayed) {
        this.logger.warn(
          `teyca sync ${pass.userId}: коррекция ${delta} уже была (replay) — сворка в конце прохода поправит`,
        );
      }
      report.adjusted += 1;
    } else {
      report.unchanged += 1;
    }

    balances[pass.userId] = pass.bonus;
    await this.saveMirror(existing.id, refs, balances);
  }

  /** Миграция старого одиночного зеркала в карту балансов (одна карта). */
  private legacyMirror(refs: Record<string, unknown>): Record<string, number> {
    if (typeof refs.teycaBalance !== "number" || typeof refs.teycaUserId !== "string") return {};
    return { [refs.teycaUserId]: refs.teycaBalance };
  }

  private async mustAccount(memberId: string): Promise<string> {
    const [account] = await this.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.memberId, memberId))
      .limit(1);
    if (!account) throw new ConflictException("У участника нет счёта");
    return account.id;
  }

  /**
   * Сверка в конце прохода: Σ зеркала карт против баланса счёта. Ловит
   * потерянные replay-коррекции и любые накопившиеся расхождения.
   */
  private async reconcileBalances(
    tenant: { id: string; slug: string },
    report: TeycaSyncReport,
  ): Promise<void> {
    const mismatches = await this.db
      .select({
        memberId: members.id,
        balancePoints: accounts.balancePoints,
        target: sql<number>`coalesce((select sum(v::numeric) from jsonb_each_text(${members.externalRefs} -> 'teycaBalances') as t(k, v)), 0)`,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(and(eq(members.tenantId, tenant.id), sql`${members.externalRefs} ? 'teycaBalances'`));
    for (const row of mismatches) {
      const target = Math.round(Number(row.target));
      if (target === row.balancePoints) continue;
      const delta = target - row.balancePoints;
      try {
        await this.ledger.syncAdjustment({
          tenantId: tenant.id,
          accountId: row.memberId,
          points: delta,
          reason: `Синхронизация Тейки: сверка зеркала (${row.balancePoints} → ${target})`,
          idempotencyKey: `teyca-sum:${row.memberId}:${row.balancePoints}-${target}`,
        });
        report.reconciled += 1;
      } catch (error) {
        report.errors += 1;
        this.logger.warn(
          `teyca reconcile ${row.memberId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** Новый участник: карта, счёт, начальный баланс — одной транзакцией. */
  private async registerMember(
    tenant: { id: string; slug: string },
    phone: string,
    pass: TeycaPass,
    report: TeycaSyncReport,
  ): Promise<void> {
    const created = await this.db.transaction(async (tx) => {
      const cardNumber = await nextCardNumber(tx, tenant.id);
      const [member] = await tx
        .insert(members)
        .values({
          tenantId: tenant.id,
          phone,
          cardNumber,
          lastName: pass.lastName,
          firstName: pass.firstName,
          middleName: pass.middleName,
          birthDate: pass.birthDate,
          source: "import_teyca",
          externalRefs: {
            teycaUserId: pass.userId,
            teycaBalances: { [pass.userId]: pass.bonus },
          },
        })
        .onConflictDoNothing()
        .returning();
      if (!member) return false; // дубликат телефона в параллели
      await tx.insert(accounts).values({ memberId: member.id, tenantId: tenant.id });
      // ADR 0014: новый участник зеркала сразу становится контрагентом
      // МойСклада — prerequisite начислений poller'ом после cutover.
      await enqueueCounterpartySync(tx, member.id, tenant.id);
      if (pass.bonus > 0) {
        const [account] = await tx
          .select({ id: accounts.id })
          .from(accounts)
          .where(eq(accounts.memberId, member.id))
          .limit(1);
        if (account) {
          await this.ledger.importOpeningTx(tx, {
            tenantId: tenant.id,
            accountId: account.id,
            points: pass.bonus,
            idempotencyKey: `teyca-import:${pass.userId}`,
            sourceFile: "teyca-api",
          });
          report.openingGiven += 1;
        }
      }
      return true;
    }).catch((error: unknown) => {
      if (isUniqueViolation(error)) return false;
      throw error;
    });
    if (created) report.membersCreated += 1;
    else report.unchanged += 1;
  }

  private async saveMirror(
    memberId: string,
    refs: Record<string, unknown>,
    balances: Record<string, number>,
  ): Promise<void> {
    const { teycaBalance: _legacy, ...rest } = refs;
    void _legacy;
    await this.db
      .update(members)
      .set({ externalRefs: { ...rest, teycaBalances: balances } })
      .where(eq(members.id, memberId));
  }

  private async mustTenant(slug: string): Promise<{ id: string; slug: string }> {
    const [tenant] = await this.db
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.slug, slug))
      .limit(1);
    if (!tenant) throw new ConflictException(`Неизвестная сеть ${slug}`);
    return tenant;
  }
}
