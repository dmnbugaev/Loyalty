import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { and, eq } from "drizzle-orm";
import { normalizePhone } from "../../common/phone.js";
import { DB, type Db } from "../../database/database.module.js";
import { accounts, members, tenants } from "../../database/schema.js";
import { nextCardNumber } from "../../members/card-number.js";
import { LedgerService } from "../../ledger/ledger.service.js";
import { isUniqueViolation } from "../../common/pg-errors.js";
import { TeycaClient, type TeycaPass } from "./teyca.client.js";

export interface TeycaSyncReport {
  ranAt: string;
  durationMs: number;
  passes: number;
  membersCreated: number;
  openingGiven: number;
  adjusted: number;
  unchanged: number;
  skippedPhone: number;
  errors: number;
  errorSamples: string[];
}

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
 * step with Teyca balances through idempotent ledger adjustments. At the
 * cutover the sync is switched off (TEYCA_SYNC_ENABLED=false) and Loya
 * becomes the system of record; nothing was ever written back to Teyca.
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
        `Синхронизация Тейки: карт ${report.passes}, новых участников ${report.membersCreated}, коррекций ${report.adjusted}, ошибок ${report.errors}`,
      );
    } catch (error) {
      this.logger.warn(
        `Синхронизация Тейки упала: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Полный проход по всем картам Тейки. Ручной запуск — тот же мьютекс. */
  async syncAll(opts?: { maxPasses?: number }): Promise<TeycaSyncReport> {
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
          if (opts?.maxPasses !== undefined && report.passes >= opts.maxPasses) return this.finish(report, startedAt);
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
      return this.finish(report, startedAt);
    } finally {
      this.running = false;
    }
  }

  private finish(report: TeycaSyncReport, startedAt: number): TeycaSyncReport {
    report.durationMs = Date.now() - startedAt;
    return report;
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
    const mirror = typeof refs.teycaBalance === "number" ? refs.teycaBalance : undefined;
    if (mirror === undefined) {
      // Участник существовал до синхронизации. Нулевой баланс — ставим
      // зеркало и начисляем баллы Тейки как начальные; ненулевой — только
      // фиксируем зеркало (начислять поверх чужих баллов нельзя).
      const [account] = await this.db
        .select({ id: accounts.id, balancePoints: accounts.balancePoints })
        .from(accounts)
        .where(eq(accounts.memberId, existing.id))
        .limit(1);
      if (!account) {
        report.errors += 1;
        return;
      }
      if (account.balancePoints === 0 && pass.bonus > 0) {
        await this.ledger.syncAdjustment({
          tenantId: tenant.id,
          accountId: account.id,
          points: pass.bonus,
          reason: "Синхронизация Тейки: начальный баланс",
          idempotencyKey: `teyca-import:${pass.userId}`,
        });
        report.openingGiven += 1;
      } else if (pass.bonus !== account.balancePoints) {
        this.logger.warn(
          `teyca sync ${pass.userId}: существующий участник с ненулевым балансом (${account.balancePoints}), зеркало Тейки ${pass.bonus} — без начисления`,
        );
      }
      await this.saveMirror(existing.id, refs, pass);
      report.unchanged += 1;
      return;
    }

    const delta = pass.bonus - mirror;
    if (delta !== 0) {
      const [account] = await this.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.memberId, existing.id))
        .limit(1);
      if (!account) {
        report.errors += 1;
        return;
      }
      const result = await this.ledger.syncAdjustment({
        tenantId: tenant.id,
        accountId: account.id,
        points: delta,
        reason: `Синхронизация Тейки: ${delta > 0 ? "начисление" : "списание"} в Тейке (${mirror} → ${pass.bonus})`,
        idempotencyKey: `teyca:${pass.userId}:${mirror}-${pass.bonus}`,
      });
      if (result.replayed) {
        this.logger.warn(
          `teyca sync ${pass.userId}: коррекция ${delta} уже была (replay) — зеркало обновлено на ${pass.bonus}`,
        );
      }
      report.adjusted += 1;
    } else {
      report.unchanged += 1;
    }
    await this.saveMirror(existing.id, refs, pass);
  }

  /** Новый участник: карта, счёт, начальный баланс — одной транзакцией. */
  private async registerMember(
    tenant: { id: string; slug: string },
    phone: string,
    pass: TeycaPass,
    report: TeycaSyncReport,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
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
            teycaBalance: pass.bonus,
          },
        })
        .onConflictDoNothing()
        .returning();
      if (!member) {
        // Параллельная регистрация — не наша забота больше.
        return;
      }
      await tx.insert(accounts).values({ memberId: member.id, tenantId: tenant.id });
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
    }).catch((error: unknown) => {
      if (isUniqueViolation(error)) return; // дубликат телефона в параллели
      throw error;
    });
    report.membersCreated += 1;
  }

  private async saveMirror(
    memberId: string,
    refs: Record<string, unknown>,
    pass: TeycaPass,
  ): Promise<void> {
    const nextRefs = {
      ...refs,
      teycaUserId: pass.userId,
      teycaBalance: pass.bonus,
    };
    await this.db
      .update(members)
      .set({ externalRefs: nextRefs })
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
