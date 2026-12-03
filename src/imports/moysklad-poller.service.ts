import { ConflictException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { tenants } from "../database/schema.js";
import { MoyskladWebhookService } from "./moysklad-webhook.service.js";
import { MoySkladClient, type MsCounterparty, type MsSaleDocument } from "./moysklad.client.js";

export interface PollEntityStats {
  processed: number;
  skipped: number;
  errors: number;
}

export interface PollTenantReport {
  slug: string;
  counterparties: PollEntityStats;
  sales: PollEntityStats;
  cursor: string | null;
}

export interface PollReport {
  ranAt: string;
  tenants: PollTenantReport[];
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
/** Первый проход после старта: догоняем то, что случилось, пока сервис лежал. */
const RESTART_CATCHUP_MS = 30 * 60 * 1000;

/**
 * Сети, которые опрашивает poller: MOYSKLAD_POLL_TENANTS со списком slug'ов
 * через запятую (например, "bunker" — при откате ПроХука на Тейку, чтобы
 * продажи не начислялись дважды: Тейкой через её вебхуки и poller'ом).
 * Не задано — опрашиваются все активные сети, как раньше.
 */
export function pollTenantsFilter(): Set<string> | null {
  const raw = process.env.MOYSKLAD_POLL_TENANTS?.trim();
  if (!raw) return null;
  return new Set(
    raw
      .split(",")
      .map((slug) => slug.trim().toLowerCase())
      .filter(Boolean),
  );
}

function boolEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") return undefined;
  return ["1", "true", "yes", "on"].includes(value);
}

/**
 * Poll-based MoySklad intake (replacement for webhooks, decision of the
 * owner 29.11.2026: the system must work without any push channel).
 * Every interval each active network walks the entities updated since the
 * previous successful pass (MoySklad updatedFrom) and runs the exact same
 * sync code as the webhook path — idempotency anchors are identical
 * (moysklad:<entity>:<id>), so a poll never double-accrues, and switching
 * to webhooks later (or running both) stays safe.
 */
@Injectable()
export class MoyskladPollerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MoyskladPollerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** slug → "YYYY-MM-DD HH:mm:ss" of the last successful pass (MoySklad format). */
  private readonly cursors = new Map<string, string>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly webhook: MoyskladWebhookService,
  ) {}

  /** On by default in production; MOYSKLAD_POLL_ENABLED overrides either way. */
  get enabled(): boolean {
    const flag = boolEnv("MOYSKLAD_POLL_ENABLED");
    return flag ?? process.env.NODE_ENV === "production";
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log("Опрос МойСклад выключен (MOYSKLAD_POLL_ENABLED / NODE_ENV)");
      return;
    }
    const intervalMs = Number(process.env.MOYSKLAD_POLL_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    const allow = pollTenantsFilter();
    // Первый проход — с перекрытием на время простоя; идемпотентность
    // делает повторы безопасными.
    this.timer = setInterval(() => void this.runPolling(), intervalMs);
    this.timer.unref?.();
    this.logger.log(
      `Опрос МойСклад каждые ${Math.round(intervalMs / 1000)} с` +
        (allow ? ` (сети: ${[...allow].join(", ") || "нет"})` : ""),
    );
    setTimeout(() => void this.runPolling(), 15_000).unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * One pass over all active networks. Reused by the manual admin trigger;
   * guarded by the same mutex as the scheduled pass — overlapping walks would
   * just burn the shared MoySklad request budget (HTTP 429).
   */
  async pollOnce(): Promise<PollReport> {
    if (this.running) {
      throw new ConflictException("Опрос МойСклад уже выполняется — попробуйте позже");
    }
    this.running = true;
    try {
      const allow = pollTenantsFilter();
      const active = (
        await this.db
          .select({ id: tenants.id, slug: tenants.slug })
          .from(tenants)
          .where(eq(tenants.status, "active"))
      ).filter((tenant) => !allow || allow.has(tenant.slug));
      const report: PollReport = { ranAt: new Date().toISOString(), tenants: [] };
      for (const tenant of active) {
        report.tenants.push(await this.pollTenant(tenant));
      }
      return report;
    } finally {
      this.running = false;
    }
  }

  private async runPolling(): Promise<void> {
    try {
      const report = await this.pollOnce();
      const summary = report.tenants
        .map((t) => `${t.slug}: cp ${t.counterparties.processed}/${t.sales.processed} ok`)
        .join("; ");
      this.logger.log(`Опрос завершён: ${summary}`);
    } catch (error) {
      this.logger.warn(
        `Опрос упал: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async pollTenant(tenant: { id: string; slug: string }): Promise<PollTenantReport> {
    const counterpartyStats: PollEntityStats = { processed: 0, skipped: 0, errors: 0 };
    const salesStats: PollEntityStats = { processed: 0, skipped: 0, errors: 0 };
    let maxUpdated: string | null = null;

    const since = this.cursors.get(tenant.slug) ?? this.catchupCursor();
    // Строки updated — «наивное» время аккаунта МойСклад; гоняем их назад
    // verbatim (лексикографический порядок совпадает с хронологией), без
    // пересечения с таймзоной хоста. updatedFrom включительный + идемпотентные
    // начисления делают повтор границы окна безопасным — отдельное перекрытие
    // не нужно.
    const touch = (value: string | undefined): void => {
      if (value && (maxUpdated === null || value > maxUpdated)) maxUpdated = value;
    };

    // 1. Контрагенты: новые/обновлённые из бонусной программы → участники.
    for await (const row of this.moysklad.updatedSince<MsCounterparty>(
      tenant.slug,
      "counterparty",
      since,
    )) {
      touch(row.updated);
      try {
        const outcome = await this.webhook.syncCounterpartyRow(tenant, row);
        if (outcome.startsWith("skipped")) counterpartyStats.skipped += 1;
        else counterpartyStats.processed += 1;
      } catch (error) {
        counterpartyStats.errors += 1;
        this.logger.warn(
          `poll ${tenant.slug} counterparty ${row.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 2. Продажи: документы, изменённые с прошлого прохода → начисления.
    for (const entity of ["retaildemand", "demand"] as const) {
      for await (const doc of this.moysklad.updatedSince<MsSaleDocument>(tenant.slug, entity, since)) {
        touch(doc.updated);
        try {
          const outcome = await this.webhook.syncSaleDoc(tenant, entity, doc);
          if (outcome.startsWith("skipped")) salesStats.skipped += 1;
          else salesStats.processed += 1;
        } catch (error) {
          salesStats.errors += 1;
          this.logger.warn(
            `poll ${tenant.slug} ${entity} ${doc.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    // Курсор двигаем только после полного прохода: упавший проход просто
    // повторит то же окно на следующем тике (идемпотентно).
    this.cursors.set(tenant.slug, maxUpdated ?? since);
    return {
      slug: tenant.slug,
      counterparties: counterpartyStats,
      sales: salesStats,
      cursor: maxUpdated ?? since,
    };
  }

  /**
   * Первый проход после старта. UTC-время, записанное как наивное, сдвигает
   * окно назад на часовой пояс аккаунта — в безопасную сторону (догоняем
   * лишнее, идемпотентность съедает повторы).
   */
  private catchupCursor(): string {
    return toMoySkladTime(new Date(Date.now() - RESTART_CATCHUP_MS));
  }
}

/** MoySklad list filters expect "YYYY-MM-DD HH:mm:ss" (naive account time). */
function toMoySkladTime(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}
