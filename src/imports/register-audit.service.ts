import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { desc, eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import {
  systemChecks,
  tenants as tenantsTable,
} from "../database/schema.js";
import {
  type MsRetailDemandReceipt,
  type MsRetailDrawerOperation,
  type MsRetailShift,
  type MsStore,
  MoySkladClient,
  hasMoyskladToken,
} from "./moysklad.client.js";
import { telegramPost } from "../verification/telegram-transport.js";

export const REGISTER_AUDIT_KIND = "register_audit";

/** Drawer residual (proceedsCash − cashouts + cashins) that needs a human. */
const RESIDUAL_ATTENTION_MINOR = 1_000_000; // 10 000 ₽
/**
 * A receipt edited this long after its moment is worth looking at. The POS
 * itself touches documents 6–9 min after the moment (fiscal/OFD round-trip,
 * observed 24–30.12 on hundreds of card receipts), so anything shorter is
 * noise; 30 min keeps real post-factum rewrites only.
 */
const POST_EDIT_GRACE_MS = 30 * 60_000;
/** A shift open longer than this was never closed (incident class 20.12). */
const OPEN_SHIFT_ATTENTION_MS = 20 * 60 * 60_000;
/** How many violation lines go into system_checks.details. */
const MAX_VIOLATIONS_KEPT = 50;
/** Audit window: the last N days including today (MSK calendar days). */
const AUDIT_WINDOW_DAYS = 3;

/** МойСклад documents carry naive local timestamps (the accounts are MSK). */
function mskFormat(date: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

function dayOf(moment: string | undefined): string {
  return (moment ?? "").slice(0, 10);
}

function hrefId(ref: { meta?: { href?: string } } | null | undefined): string {
  return ref?.meta?.href?.split("/").pop() ?? "NO-STORE";
}

export interface RegisterAuditStoreReport {
  storeId: string;
  storeName: string;
  shifts: number;
  openShifts: number;
  closedShifts: number;
  proceedsCashMinor: number;
  cashoutMinor: number;
  cashinMinor: number;
  /** proceedsCash − cashouts + cashins over the window's closed shifts. */
  residualMinor: number;
  receipts: number;
  returns: number;
  cashReturnMinor: number;
  /** Days of the window with cash revenue but zero recorded cash-outs. */
  daysWithCashNoCashout: string[];
  violations: string[];
}

export interface RegisterAuditReport {
  windowFrom: string;
  windowTo: string;
  stores: RegisterAuditStoreReport[];
  totals: {
    residualMinor: number;
    proceedsCashMinor: number;
    receipts: number;
    attentionStores: number;
  };
}

const rubles = (minor: number) => (minor / 100).toFixed(2);

/** How many attention stores make it into the digest (Telegram length cap). */
const DIGEST_MAX_STORES = 8;

/**
 * Plain-text morning digest for the owner/managers: per network the drawer
 * residuals that need a human and how many days the store went without a
 * recorded cash-out. Null when there is nothing to report at all.
 */
export function formatRegisterAuditDigest(
  results: Record<string, RegisterAuditReport>,
): string | null {
  const slugs = Object.keys(results).sort();
  if (slugs.length === 0) return null;
  const day = (results[slugs[0]]?.windowTo ?? "").slice(0, 10);
  const lines: string[] = [`🧾 Кассы ProHook/Бункер — ${day}`];
  let anyAttention = false;
  for (const slug of slugs) {
    const report = results[slug];
    const label = slug === "prohook" ? "ProHook" : slug === "bunker" ? "Бункер" : slug;
    const attention = report.stores
      .filter((store) => store.violations.length > 0)
      .sort((a, b) => b.residualMinor - a.residualMinor);
    if (attention.length === 0) {
      lines.push(`${label}: ✅ замечаний нет (смена закрыта, изъятия оформлены)`);
      continue;
    }
    anyAttention = true;
    const residualTotal = report.totals.residualMinor;
    lines.push(
      `${label}: ${attention.length} из ${report.stores.length} точек — остаток всего ${rubles(residualTotal)} ₽`,
    );
    for (const store of attention.slice(0, DIGEST_MAX_STORES)) {
      const days = store.daysWithCashNoCashout.length;
      lines.push(
        `• ${store.storeName} — ${rubles(store.residualMinor)} ₽` +
          (days > 0 ? ` (${days} дн. без изъятий)` : ""),
      );
    }
    if (attention.length > DIGEST_MAX_STORES) {
      lines.push(`… и ещё ${attention.length - DIGEST_MAX_STORES} точек`);
    }
  }
  if (!anyAttention) lines.push("✅ по всем точкам обеих сетей замечаний нет");
  return lines.join("\n");
}

/**
 * Nightly cash-register audit against MoySklad (the only source of truth for
 * drawer money — Loya keeps no cash tables). Per store it reconstructs the
 * drawer residual (closed-shift proceedsCash − retaildrawercashout +
 * retaildrawercashin) and checks receipt invariants; anything that needs a
 * human lands in system_checks (kind {@link REGISTER_AUDIT_KIND}) with
 * ok=false, mirroring the 20–29.12 reconciliation scripts that until now
 * were run by hand after the owner noticed a drifting counter.
 *
 * The audit NEVER writes to MoySklad: after the 29.12 rollback lesson the
 * drawer counter is real money, and corrective documents are posted only by
 * the owner-confirmed fix scripts.
 */
@Injectable()
export class RegisterAuditService {
  private readonly logger = new Logger(RegisterAuditService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ms: MoySkladClient,
  ) {}

  /** Audits every active tenant that has a MoySklad token. */
  async runForAllTenants(): Promise<Record<string, RegisterAuditReport>> {
    const targets = await this.db
      .select({ id: tenantsTable.id, slug: tenantsTable.slug })
      .from(tenantsTable)
      .where(eq(tenantsTable.status, "active"));
    const results: Record<string, RegisterAuditReport> = {};
    for (const target of targets) {
      if (!hasMoyskladToken(target.slug)) continue;
      try {
        results[target.slug] = await this.runForTenant(
          target.id,
          target.slug,
        );
      } catch (error) {
        this.logger.error(
          `register audit failed for ${target.slug}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
        await this.db.insert(systemChecks).values({
          kind: REGISTER_AUDIT_KIND,
          tenantId: target.id,
          ok: false,
          details: {
            error: error instanceof Error ? error.message : "unknown",
          },
        });
      }
    }
    await this.notifyTelegram(results);
    return results;
  }

  /**
   * Morning digest to the owner/managers chats. Opt-in: only when both
   * TELEGRAM_REGISTER_AUDIT_BOT_TOKEN and TELEGRAM_REGISTER_AUDIT_CHAT_ID
   * (a single id or a comma-separated list) are set. Best-effort — a failed
   * send never fails the audit itself.
   */
  private async notifyTelegram(
    results: Record<string, RegisterAuditReport>,
  ): Promise<void> {
    const chatIds = (process.env.TELEGRAM_REGISTER_AUDIT_CHAT_ID ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const botToken = process.env.TELEGRAM_REGISTER_AUDIT_BOT_TOKEN?.trim();
    if (chatIds.length === 0 || !botToken) return;
    const text = formatRegisterAuditDigest(results);
    if (!text) return;
    for (const chatId of chatIds) {
      const response = await telegramPost(
        `/bot${botToken}/sendMessage`,
        JSON.stringify({ chat_id: chatId, text }),
      );
      if (!response.ok) {
        this.logger.error(
          `register audit digest not delivered to chat ${chatId}: HTTP ${response.status} ${response.body.slice(0, 160)}`,
        );
      }
    }
  }

  /** Latest stored audit rows (newest first) for the admin endpoint. */
  async recentChecks(limit = 14) {
    return this.db
      .select()
      .from(systemChecks)
      .where(eq(systemChecks.kind, REGISTER_AUDIT_KIND))
      .orderBy(desc(systemChecks.ranAt))
      .limit(limit);
  }

  /** Manual run scoped to one tenant (admin panel trigger). */
  async runForActorTenant(tenantId: string): Promise<RegisterAuditReport> {
    const [tenant] = await this.db
      .select({ id: tenantsTable.id, slug: tenantsTable.slug })
      .from(tenantsTable)
      .where(eq(tenantsTable.id, tenantId));
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);
    const report = await this.runForTenant(tenant.id, tenant.slug);
    // A manual run delivers the digest too — the workflow trigger logs in as
    // a network admin, and without this the "run now" button silently sent
    // nothing (observed 30.12: the owner pressed run, no message arrived).
    await this.notifyTelegram({ [tenant.slug]: report });
    return report;
  }

  /**
   * One tenant pass: walks shifts, drawer operations and receipts of the
   * window, computes per-store residual and violations, stores the check.
   */
  async runForTenant(
    tenantId: string,
    slug: string,
  ): Promise<RegisterAuditReport> {
    const now = new Date();
    const from = new Date(now.getTime() - (AUDIT_WINDOW_DAYS - 1) * 86_400_000);
    const fromMsk = `${mskFormat(from).slice(0, 10)} 00:00:00`;
    const toMsk = mskFormat(now);
    const filter = `moment>=${fromMsk};moment<=${toMsk}`;

    const storeNames = new Map<string, string>();
    for await (const store of this.ms.listEntity<MsStore>(slug, "retailstore")) {
      storeNames.set(store.id, store.name ?? store.id);
    }

    const shifts: MsRetailShift[] = [];
    for await (const row of this.ms.listEntity<MsRetailShift>(
      slug,
      "retailshift",
      filter,
    )) {
      shifts.push(row);
    }
    const cashouts: MsRetailDrawerOperation[] = [];
    for await (const row of this.ms.listEntity<MsRetailDrawerOperation>(
      slug,
      "retaildrawercashout",
      filter,
    )) {
      cashouts.push(row);
    }
    const cashins: MsRetailDrawerOperation[] = [];
    for await (const row of this.ms.listEntity<MsRetailDrawerOperation>(
      slug,
      "retaildrawercashin",
      filter,
    )) {
      cashins.push(row);
    }
    const receipts: MsRetailDemandReceipt[] = [];
    for await (const row of this.ms.listEntity<MsRetailDemandReceipt>(
      slug,
      "retaildemand",
      filter,
    )) {
      receipts.push(row);
    }

    const cashoutByShift = new Map<string, number>();
    for (const op of cashouts) {
      const shiftId = op.retailShift?.meta?.href?.split("/").pop();
      if (shiftId) {
        cashoutByShift.set(
          shiftId,
          (cashoutByShift.get(shiftId) ?? 0) + (op.sum ?? 0),
        );
      }
    }
    const cashinByShift = new Map<string, number>();
    for (const op of cashins) {
      const shiftId = op.retailShift?.meta?.href?.split("/").pop();
      if (shiftId) {
        cashinByShift.set(
          shiftId,
          (cashinByShift.get(shiftId) ?? 0) + (op.sum ?? 0),
        );
      }
    }

    interface StoreAccumulator {
      shifts: number;
      openShifts: number;
      closedShifts: number;
      proceedsCashMinor: number;
      cashoutMinor: number;
      cashinMinor: number;
      receipts: number;
      returns: number;
      cashReturnMinor: number;
      /** day → cash revenue (kopecks) of receipts. */
      cashByDay: Map<string, number>;
      /** days that had at least one recorded cash-out. */
      cashoutDays: Set<string>;
      violations: string[];
    }
    const stores = new Map<string, StoreAccumulator>();
    const storeOf = (id: string): StoreAccumulator => {
      let acc = stores.get(id);
      if (!acc) {
        acc = {
          shifts: 0,
          openShifts: 0,
          closedShifts: 0,
          proceedsCashMinor: 0,
          cashoutMinor: 0,
          cashinMinor: 0,
          receipts: 0,
          returns: 0,
          cashReturnMinor: 0,
          cashByDay: new Map(),
          cashoutDays: new Set(),
          violations: [],
        };
        stores.set(id, acc);
      }
      return acc;
    };

    const shiftStore = new Map<string, string>();
    for (const shift of shifts) {
      const storeId = hrefId(shift.retailStore);
      shiftStore.set(shift.id, storeId);
      const acc = storeOf(storeId);
      acc.shifts += 1;
      const closed = Boolean(shift.closeDate);
      if (!closed) {
        acc.openShifts += 1;
        const openedAt = shift.moment ? Date.parse(`${shift.moment.replace(" ", "T")}+03:00`) : NaN;
        if (!Number.isNaN(openedAt) && now.getTime() - openedAt > OPEN_SHIFT_ATTENTION_MS) {
          acc.violations.push(
            `ОТКРЫТАЯ СМЕНА ${shift.name ?? shift.id} с ${shift.moment} (не закрыта >20 ч)`,
          );
        }
        continue;
      }
      acc.closedShifts += 1;
      acc.proceedsCashMinor += shift.proceedsCash ?? 0;
      acc.cashoutMinor += cashoutByShift.get(shift.id) ?? 0;
      acc.cashinMinor += cashinByShift.get(shift.id) ?? 0;
    }

    // Drawer operations carry no retailStore of their own — the store is
    // whatever retail shift they are bound to (MS support guidance, 29.12).
    for (const op of cashouts) {
      const shiftId = op.retailShift?.meta?.href?.split("/").pop();
      const storeId = shiftId ? shiftStore.get(shiftId) : undefined;
      if (!storeId) continue; // bound to a shift outside the window
      const day = dayOf(op.moment);
      if (day) storeOf(storeId).cashoutDays.add(day);
    }

    const seenReceiptNumbers = new Set<string>();
    for (const receipt of receipts) {
      const storeId = hrefId(receipt.retailStore);
      const acc = storeOf(storeId);
      acc.receipts += 1;
      const day = dayOf(receipt.moment);
      const sum = receipt.sum ?? 0;
      const paid = (receipt.cashSum ?? 0) + (receipt.noCashSum ?? 0);
      if (day) {
        acc.cashByDay.set(day, (acc.cashByDay.get(day) ?? 0) + (receipt.cashSum ?? 0));
      }
      if (paid > sum) {
        acc.violations.push(
          `ОПЛАТА БОЛЬШЕ СУММЫ: ${day} ${receipt.name ?? receipt.id} сумма ${(sum / 100).toFixed(2)} оплачено ${(paid / 100).toFixed(2)}`,
        );
      }
      if (sum === 0) {
        acc.violations.push(`ПУСТОЙ ЧЕК: ${day} ${receipt.name ?? receipt.id}`);
      }
      const numberKey = `${storeId}|${day}|${receipt.name ?? receipt.id}`;
      if (seenReceiptNumbers.has(numberKey)) {
        acc.violations.push(
          `ДУБЛЬ НОМЕРА: ${day} ${receipt.name ?? receipt.id}`,
        );
      }
      seenReceiptNumbers.add(numberKey);
      if (receipt.moment && receipt.updated) {
        const delta = Date.parse(receipt.updated) - Date.parse(receipt.moment);
        if (delta > POST_EDIT_GRACE_MS) {
          acc.violations.push(
            `ПРАВКА +${Math.round(delta / 60000)}м: ${day} ${receipt.name ?? receipt.id}`,
          );
        }
      }
    }

    for await (const ret of this.ms.listEntity<MsRetailDemandReceipt>(
      slug,
      "retailsalesreturn",
      filter,
    )) {
      const storeId = hrefId(ret.retailStore);
      const acc = storeOf(storeId);
      acc.returns += 1;
      if ((ret.cashSum ?? 0) > 0) {
        acc.cashReturnMinor += ret.cashSum ?? 0;
      }
    }

    const report: RegisterAuditReport = {
      windowFrom: fromMsk,
      windowTo: toMsk,
      stores: [],
      totals: {
        residualMinor: 0,
        proceedsCashMinor: 0,
        receipts: 0,
        attentionStores: 0,
      },
    };
    for (const [storeId, acc] of stores) {
      const residual =
        acc.proceedsCashMinor - acc.cashoutMinor + acc.cashinMinor;
      const daysWithCashNoCashout = [...acc.cashByDay.entries()]
        .filter(([day, cash]) => cash > 0 && !acc.cashoutDays.has(day))
        .map(([day]) => day)
        .sort();
      const violations = [...acc.violations];
      if (residual > RESIDUAL_ATTENTION_MINOR) {
        violations.push(
          `ОСТАТОК В ЯЩИКЕ ${(residual / 100).toFixed(2)} ₽ за ${AUDIT_WINDOW_DAYS} дня — изъятия не записаны?`,
        );
      }
      if (daysWithCashNoCashout.length > 0 && acc.cashoutDays.size === 0) {
        violations.push(
          `НЕТ ИЗЪЯТИЙ ${daysWithCashNoCashout.length} дн. при нал-выручке (${daysWithCashNoCashout.join(", ")})`,
        );
      }
      report.stores.push({
        storeId,
        storeName: storeNames.get(storeId) ?? storeId,
        shifts: acc.shifts,
        openShifts: acc.openShifts,
        closedShifts: acc.closedShifts,
        proceedsCashMinor: acc.proceedsCashMinor,
        cashoutMinor: acc.cashoutMinor,
        cashinMinor: acc.cashinMinor,
        residualMinor: residual,
        receipts: acc.receipts,
        returns: acc.returns,
        cashReturnMinor: acc.cashReturnMinor,
        daysWithCashNoCashout,
        violations: violations.slice(0, MAX_VIOLATIONS_KEPT),
      });
      report.totals.residualMinor += residual;
      report.totals.proceedsCashMinor += acc.proceedsCashMinor;
      report.totals.receipts += acc.receipts;
      if (violations.length > 0) report.totals.attentionStores += 1;
    }
    report.stores.sort((a, b) => b.residualMinor - a.residualMinor);

    const ok = report.totals.attentionStores === 0;
    await this.db.insert(systemChecks).values({
      kind: REGISTER_AUDIT_KIND,
      tenantId,
      ok,
      details: report as unknown as Record<string, unknown>,
    });
    if (!ok) {
      this.logger.warn(
        `register audit ATTENTION for ${slug}: ${report.totals.attentionStores} store(s), residual ${(report.totals.residualMinor / 100).toFixed(2)} ₽ — see system_checks`,
      );
    }
    return report;
  }

  /** 05:00 MSK: after the night shifts close, before the morning ones open. */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  private async scheduled(): Promise<void> {
    try {
      await this.runForAllTenants();
    } catch (error) {
      this.logger.error(
        `register audit failed: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      );
    }
  }
}
