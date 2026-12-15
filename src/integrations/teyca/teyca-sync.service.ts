import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import { normalizePhone } from '../../common/phone.js';
import { DB, type Db } from '../../database/database.module.js';
import {
  accounts,
  ledgerEntries,
  members,
  systemSettings,
  tenants,
} from '../../database/schema.js';
import { nextCardNumber } from '../../members/card-number.js';
import { LedgerService } from '../../ledger/ledger.service.js';
import { isUniqueViolation } from '../../common/pg-errors.js';
import { enqueueCounterpartySync } from '../../imports/moysklad-counterparty-sync.service.js';
import { TeycaClient, type TeycaPass } from './teyca.client.js';

export interface TeycaSyncReport {
  ranAt: string;
  durationMs: number;
  passes: number;
  sourceSize: number | null;
  complete: boolean;
  staleCardsRemoved: number;
  duplicateCards: number;
  membersCreated: number;
  openingGiven: number;
  adjusted: number;
  reconciled: number;
  unchanged: number;
  skippedPhone: number;
  /** Cards quarantined without any member/ledger/mirror writes. */
  invalidBonus: number;
  errors: number;
  errorSamples: string[];
}

export const TEYCA_LAST_SYNC_KEY = 'teyca:lastSyncReport';

const DEFAULT_INTERVAL_MS = 12 * 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000;
const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 150;

type TenantRef = { id: string; slug: string };
type AccountRef = { id: string; balancePoints: number };

function boolEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === '') return undefined;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

/**
 * Teyca → Loya mirror sync (ADR 0013). A cutover pass requires a frozen
 * source: meta.size must stay stable across pages. Empty, partial, unstable,
 * duplicate or failed passes never run full stale cleanup.
 *
 * Ledger and mirror writes are separate, so every value-based idempotency
 * replay checks the original entry. Repeating the same transition from the
 * same current balance gets a deterministic account-version key; a replay
 * after the balance already changed is crash recovery and only saves mirror.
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
    const flag = boolEnv('TEYCA_SYNC_ENABLED');
    return flag ?? process.env.NODE_ENV === 'production';
  }

  get configured(): boolean {
    return this.teyca.configured;
  }

  onModuleInit(): void {
    if (!this.enabled || !this.teyca.configured) {
      this.logger.log(
        'Синхронизация Тейки выключена (TEYCA_SYNC_ENABLED / ключ не задан)',
      );
      return;
    }
    const intervalMs =
      Number(process.env.TEYCA_SYNC_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
    this.timer = setInterval(() => void this.runScheduled(), intervalMs);
    this.timer.unref?.();
    this.logger.log(
      `Синхронизация Тейки каждые ${Math.round(intervalMs / 3_600_000)} ч`,
    );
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

  async syncAll(opts?: { maxPasses?: number }): Promise<TeycaSyncReport> {
    const startedAt = Date.now();
    try {
      const report = await this.doSyncAll(opts);
      await this.saveLastReport(report);
      return report;
    } catch (error) {
      const report = this.newReport();
      report.errors = 1;
      report.errorSamples = [
        error instanceof Error ? error.message : String(error),
      ];
      report.durationMs = Date.now() - startedAt;
      await this.saveLastReport(report);
      throw error;
    }
  }

  private newReport(): TeycaSyncReport {
    return {
      ranAt: new Date().toISOString(),
      durationMs: 0,
      passes: 0,
      sourceSize: null,
      complete: false,
      staleCardsRemoved: 0,
      duplicateCards: 0,
      membersCreated: 0,
      openingGiven: 0,
      adjusted: 0,
      reconciled: 0,
      unchanged: 0,
      skippedPhone: 0,
      invalidBonus: 0,
      errors: 0,
      errorSamples: [],
    };
  }

  private async doSyncAll(opts?: {
    maxPasses?: number;
  }): Promise<TeycaSyncReport> {
    if (this.running) {
      throw new ConflictException(
        'Синхронизация Тейки уже выполняется — попробуйте позже',
      );
    }
    if (!this.teyca.configured) {
      throw new ConflictException('Teyca API key is not configured');
    }
    this.running = true;
    const startedAt = Date.now();
    const report = this.newReport();
    try {
      const tenant = await this.mustTenant(
        process.env.TEYCA_SYNC_TENANT?.trim() || 'prohook',
      );
      const seenCards = new Map<string, string>();
      const sourceIds = new Set<string>();
      let offset = 0;
      let size = Number.MAX_SAFE_INTEGER;
      let expectedSize: number | null = null;
      let sourceSizeChanged = false;
      while (offset < size) {
        const page = await this.teyca.passesPage(PAGE_SIZE, offset);
        if (expectedSize === null) expectedSize = page.size;
        else if (expectedSize !== page.size) sourceSizeChanged = true;
        size = page.size;
        report.sourceSize = size;
        for (const pass of page.passes) {
          if (
            opts?.maxPasses !== undefined &&
            report.passes >= opts.maxPasses
          ) {
            return this.finish(report, startedAt);
          }
          report.passes += 1;
          if (sourceIds.has(pass.userId)) {
            report.duplicateCards += 1;
            continue;
          }
          sourceIds.add(pass.userId);
          try {
            const memberId = await this.syncPass(tenant, pass, report);
            if (memberId) seenCards.set(pass.userId, memberId);
          } catch (error) {
            report.errors += 1;
            const message =
              error instanceof Error ? error.message : String(error);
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
      report.complete =
        size > 0 &&
        !sourceSizeChanged &&
        offset >= size &&
        report.passes === size &&
        report.errors === 0 &&
        report.skippedPhone === 0 &&
        report.invalidBonus === 0 &&
        report.duplicateCards === 0;
      if (report.complete && seenCards.size === report.passes) {
        await this.removeStaleCards(tenant, seenCards, report);
      }
      // An empty response is unproven, never authorization to zero balances.
      if (report.passes > 0) await this.reconcileBalances(tenant, report);
      return this.finish(report, startedAt);
    } finally {
      this.running = false;
    }
  }

  private finish(report: TeycaSyncReport, startedAt: number): TeycaSyncReport {
    report.durationMs = Date.now() - startedAt;
    return report;
  }

  private async saveLastReport(report: TeycaSyncReport): Promise<void> {
    try {
      await this.db
        .insert(systemSettings)
        .values({
          key: TEYCA_LAST_SYNC_KEY,
          value: report,
          description: 'Последний отчёт синхронизации Тейки (ADR 0013)',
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
    tenant: TenantRef,
    pass: TeycaPass,
    report: TeycaSyncReport,
  ): Promise<string | null> {
    // Quarantine before phone mapping, ownership moves, ledger or mirror writes.
    if (pass.invalidBonus) {
      report.invalidBonus += 1;
      return null;
    }
    let phone: string;
    try {
      phone = normalizePhone(pass.phone);
    } catch {
      report.skippedPhone += 1;
      return null;
    }

    const [existing] = await this.db
      .select({ id: members.id, externalRefs: members.externalRefs })
      .from(members)
      .where(and(eq(members.tenantId, tenant.id), eq(members.phone, phone)))
      .limit(1);
    const owners = await this.db
      .select({ id: members.id, externalRefs: members.externalRefs })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenant.id),
          or(
            sql`${members.externalRefs}->'teycaBalances' ? ${pass.userId}`,
            and(
              sql`${members.externalRefs} ? 'teycaBalance'`,
              sql`${members.externalRefs}->>'teycaUserId' = ${pass.userId}`,
            ),
          ),
        ),
      );

    const movedToAnotherMember = owners.some(
      (owner) => owner.id !== existing?.id,
    );
    // A move is completed card-by-card before the new owner can be credited.
    for (const owner of owners) {
      if (owner.id !== existing?.id) {
        await this.closeCard(tenant, owner, pass.userId, 'move', report);
      }
    }
    if (!existing) return this.registerMember(tenant, phone, pass, report);

    const refs = (existing.externalRefs ?? {}) as Record<string, unknown>;
    const balances = this.readMirror(refs);
    const prevBonus = balances[pass.userId];
    if (prevBonus === undefined) {
      const account = await this.mustAccount(existing.id);
      const operation = await this.newCardOperation(
        pass.userId,
        existing.id,
        account.id,
        movedToAnotherMember,
        this.readCloseMarker(refs, pass.userId),
      );
      if (operation.committedPoints !== null) {
        const target = Object.values(balances).reduce(
          (sum, bonus) => sum + bonus,
          pass.bonus,
        );
        const delta = target - account.balancePoints;
        if (delta !== 0) {
          await this.adjustWithRecovery({
            tenantId: tenant.id,
            account,
            points: delta,
            reason: `Синхронизация Тейки: восстановление карты ${pass.userId} (${account.balancePoints} → ${target})`,
            baseKey: `teyca-new:${pass.userId}:${existing.id}:recover:${account.balancePoints}-${target}`,
            allowRepeat: true,
          });
          report.adjusted += 1;
        } else {
          report.unchanged += 1;
        }
      } else if (pass.bonus !== 0) {
        await this.adjustWithRecovery({
          tenantId: tenant.id,
          account,
          points: pass.bonus,
          reason: `Синхронизация Тейки: добавлена карта ${pass.userId} (+${pass.bonus})`,
          baseKey: operation.key,
          allowRepeat: false,
        });
        report.adjusted += 1;
      } else {
        report.unchanged += 1;
      }
    } else if (prevBonus !== pass.bonus) {
      const account = await this.mustAccount(existing.id);
      await this.adjustWithRecovery({
        tenantId: tenant.id,
        account,
        points: pass.bonus - prevBonus,
        reason: `Синхронизация Тейки: карта ${pass.userId} (${prevBonus} → ${pass.bonus})`,
        baseKey: await this.transitionAdjustmentKey(
          `teyca:${pass.userId}:${prevBonus}-${pass.bonus}`,
          existing.id,
          account.id,
        ),
        allowRepeat: true,
        repeatBalance: prevBonus,
      });
      report.adjusted += 1;
    } else {
      report.unchanged += 1;
    }

    await this.saveCardMirror(existing.id, pass.userId, pass.bonus);
    return existing.id;
  }

  private readMirror(refs: Record<string, unknown>): Record<string, number> {
    if (typeof refs.teycaBalances === 'object' && refs.teycaBalances !== null) {
      return refs.teycaBalances as Record<string, number>;
    }
    return this.legacyMirror(refs);
  }

  private legacyMirror(refs: Record<string, unknown>): Record<string, number> {
    if (
      typeof refs.teycaBalance !== 'number' ||
      typeof refs.teycaUserId !== 'string'
    ) {
      return {};
    }
    return { [refs.teycaUserId]: refs.teycaBalance };
  }

  private async mustAccount(memberId: string): Promise<AccountRef> {
    const [account] = await this.db
      .select({ id: accounts.id, balancePoints: accounts.balancePoints })
      .from(accounts)
      .where(eq(accounts.memberId, memberId))
      .limit(1);
    if (!account) throw new ConflictException('У участника нет счёта');
    return account;
  }

  private async transitionAdjustmentKey(
    baseKey: string,
    memberId: string,
    accountId: string,
  ): Promise<string> {
    const scopedKey = `${baseKey}:${memberId}`;
    const rows = await this.db
      .select({
        key: ledgerEntries.idempotencyKey,
        accountId: ledgerEntries.accountId,
      })
      .from(ledgerEntries)
      .where(
        or(
          eq(ledgerEntries.idempotencyKey, baseKey),
          eq(ledgerEntries.idempotencyKey, scopedKey),
        ),
      );
    const legacy = rows.find((row) => row.key === baseKey);
    if (legacy?.accountId === accountId) return baseKey;
    if (rows.some((row) => row.key === scopedKey)) return scopedKey;
    return legacy ? scopedKey : baseKey;
  }

  private readCloseMarker(
    refs: Record<string, unknown>,
    userId: string,
  ): Date | null {
    if (typeof refs.teycaClosedAt !== 'object' || refs.teycaClosedAt === null) {
      return null;
    }
    const value = (refs.teycaClosedAt as Record<string, unknown>)[userId];
    if (typeof value !== 'string') return null;
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp) : null;
  }

  private async newCardOperation(
    userId: string,
    memberId: string,
    accountId: string,
    movedToAnotherMember: boolean,
    closeMarker: Date | null,
  ): Promise<{ key: string; committedPoints: number | null }> {
    const legacyKey = `teyca-new:${userId}`;
    const scopedKey = `${legacyKey}:${memberId}`;
    const closePrefixes = [
      `teyca-stale:${userId}:${memberId}:`,
      `teyca-move:${userId}:${memberId}:`,
    ];
    const rows = await this.db
      .select({
        key: ledgerEntries.idempotencyKey,
        accountId: ledgerEntries.accountId,
        points: ledgerEntries.points,
        createdAt: ledgerEntries.createdAt,
      })
      .from(ledgerEntries)
      .where(
        or(
          sql`starts_with(${ledgerEntries.idempotencyKey}, ${legacyKey})`,
          ...closePrefixes.map(
            (prefix) =>
              sql`starts_with(${ledgerEntries.idempotencyKey}, ${prefix})`,
          ),
        ),
      );
    const keyedRows = rows.filter(
      (row): row is typeof row & { key: string } => row.key !== null,
    );
    const legacy = keyedRows.find((row) => row.key === legacyKey);
    const additions = keyedRows.filter(
      (row) =>
        row.accountId === accountId &&
        (row.key === legacyKey ||
          row.key === scopedKey ||
          row.key.startsWith(`${scopedKey}:v`) ||
          row.key.startsWith(`${scopedKey}:adjust:`)),
    );
    const closes = keyedRows.filter((row) =>
      closePrefixes.some((prefix) => row.key.startsWith(prefix)),
    );
    let latestCloseAt = closes.reduce<Date | null>(
      (latest, row) =>
        !latest || row.createdAt > latest ? row.createdAt : latest,
      null,
    );
    if (closeMarker && (!latestCloseAt || closeMarker > latestCloseAt)) {
      latestCloseAt = closeMarker;
    }
    const currentCycle = additions
      .filter((row) => !latestCloseAt || row.createdAt > latestCloseAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (currentCycle[0]) {
      return {
        key: currentCycle[0].key,
        committedPoints: currentCycle.reduce((sum, row) => sum + row.points, 0),
      };
    }
    if (latestCloseAt) {
      return {
        key: `${scopedKey}:v${additions.length}`,
        committedPoints: null,
      };
    }
    return {
      key:
        movedToAnotherMember || (legacy && legacy.accountId !== accountId)
          ? scopedKey
          : legacyKey,
      committedPoints: null,
    };
  }

  private async adjustWithRecovery(input: {
    tenantId: string;
    account: AccountRef;
    points: number;
    reason: string;
    baseKey: string;
    allowRepeat: boolean;
    repeatBalance?: number;
  }): Promise<void> {
    const adjust = (key: string) =>
      this.ledger.syncAdjustment({
        tenantId: input.tenantId,
        accountId: input.account.id,
        points: input.points,
        reason: input.reason,
        idempotencyKey: key,
      });
    const result = await adjust(input.baseKey);
    if (!result.replayed) return;
    const previous = await this.validateReplay(
      input.baseKey,
      input.account.id,
      input.points,
    );
    const isSameStartingBalance =
      input.account.balancePoints === previous.balanceBefore;
    const isExpectedCardBalance =
      input.repeatBalance === undefined ||
      input.account.balancePoints === input.repeatBalance;
    if (
      !input.allowRepeat ||
      !isSameStartingBalance ||
      !isExpectedCardBalance
    ) {
      return;
    }

    const version = await this.accountVersion(input.account.id);
    const retryKey = `${input.baseKey}:v${version}`;
    const retry = await adjust(retryKey);
    if (retry.replayed) {
      await this.validateReplay(retryKey, input.account.id, input.points);
    }
  }

  private async validateReplay(key: string, accountId: string, points: number) {
    const [entry] = await this.db
      .select({
        accountId: ledgerEntries.accountId,
        points: ledgerEntries.points,
        balanceBefore: ledgerEntries.balanceBefore,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.idempotencyKey, key))
      .limit(1);
    if (!entry || entry.accountId !== accountId || entry.points !== points) {
      throw new ConflictException(
        `Некорректный replay коррекции Тейки: ${key}`,
      );
    }
    return entry;
  }

  private async accountVersion(accountId: string): Promise<number> {
    const [row] = await this.db
      .select({ version: sql<number>`count(*)::int` })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.accountId, accountId));
    return row?.version ?? 0;
  }

  private async closeCard(
    tenant: TenantRef,
    owner: { id: string; externalRefs: unknown },
    userId: string,
    kind: 'move' | 'stale',
    report: TeycaSyncReport,
  ): Promise<void> {
    const refs = (owner.externalRefs ?? {}) as Record<string, unknown>;
    const previous = this.readMirror(refs)[userId];
    if (previous === undefined) return;
    if (previous !== 0) {
      const account = await this.mustAccount(owner.id);
      await this.adjustWithRecovery({
        tenantId: tenant.id,
        account,
        points: -previous,
        reason: `Синхронизация Тейки: закрыта карта ${userId} на прежнем участнике`,
        baseKey: `teyca-${kind}:${userId}:${owner.id}:${previous}`,
        allowRepeat: true,
      });
      report.adjusted += 1;
    }
    await this.removeCardMirror(owner.id, userId);
    report.staleCardsRemoved += 1;
  }

  private async removeStaleCards(
    tenant: TenantRef,
    seenCards: ReadonlyMap<string, string>,
    report: TeycaSyncReport,
  ): Promise<void> {
    const mirrored = await this.db
      .select({ id: members.id, externalRefs: members.externalRefs })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenant.id),
          or(
            sql`${members.externalRefs} ? 'teycaBalances'`,
            sql`${members.externalRefs} ? 'teycaBalance'`,
          ),
        ),
      );
    for (const owner of mirrored) {
      const refs = (owner.externalRefs ?? {}) as Record<string, unknown>;
      for (const userId of Object.keys(this.readMirror(refs))) {
        if (seenCards.get(userId) !== owner.id) {
          await this.closeCard(tenant, owner, userId, 'stale', report);
        }
      }
    }
  }

  private async reconcileBalances(
    tenant: TenantRef,
    report: TeycaSyncReport,
  ): Promise<void> {
    const mismatches = await this.db
      .select({
        accountId: accounts.id,
        balancePoints: accounts.balancePoints,
        target: sql<number>`coalesce((select sum(v::numeric) from jsonb_each_text(${members.externalRefs} -> 'teycaBalances') as t(k, v)), 0)`,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(members.tenantId, tenant.id),
          sql`${members.externalRefs} ? 'teycaBalances'`,
        ),
      );
    for (const row of mismatches) {
      const target = Math.round(Number(row.target));
      if (target === row.balancePoints) continue;
      try {
        await this.adjustWithRecovery({
          tenantId: tenant.id,
          account: { id: row.accountId, balancePoints: row.balancePoints },
          points: target - row.balancePoints,
          reason: `Синхронизация Тейки: сверка зеркала (${row.balancePoints} → ${target})`,
          baseKey: `teyca-sum:${row.accountId}:${row.balancePoints}-${target}`,
          allowRepeat: true,
        });
        report.reconciled += 1;
      } catch (error) {
        report.errors += 1;
        this.logger.warn(
          `teyca reconcile ${row.accountId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async registerMember(
    tenant: TenantRef,
    phone: string,
    pass: TeycaPass,
    report: TeycaSyncReport,
  ): Promise<string | null> {
    const createdMemberId = await this.db
      .transaction(async (tx) => {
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
            source: 'import_teyca',
            externalRefs: {
              teycaUserId: pass.userId,
              teycaBalances: { [pass.userId]: pass.bonus },
            },
          })
          .onConflictDoNothing()
          .returning();
        if (!member) return null;
        await tx
          .insert(accounts)
          .values({ memberId: member.id, tenantId: tenant.id });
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
              idempotencyKey: `teyca-import:${pass.userId}:${member.id}`,
              sourceFile: 'teyca-api',
            });
            report.openingGiven += 1;
          }
        }
        return member.id;
      })
      .catch((error: unknown) => {
        if (isUniqueViolation(error)) {
          throw new ConflictException(
            `Карта ${pass.userId} не привязана: конфликт уникальности`,
          );
        }
        throw error;
      });
    if (!createdMemberId) {
      throw new ConflictException(
        `Карта ${pass.userId} не привязана: конфликт уникальности участника`,
      );
    }
    report.membersCreated += 1;
    return createdMemberId;
  }

  private async saveCardMirror(
    memberId: string,
    userId: string,
    bonus: number,
  ): Promise<void> {
    await this.db
      .update(members)
      .set({
        externalRefs: sql`jsonb_set(${members.externalRefs} - 'teycaBalance', array['teycaBalances', ${userId}]::text[], ${JSON.stringify(bonus)}::jsonb, true)`,
      })
      .where(eq(members.id, memberId));
  }

  private async removeCardMirror(
    memberId: string,
    userId: string,
  ): Promise<void> {
    const closedAt = new Date().toISOString();
    await this.db
      .update(members)
      .set({
        externalRefs: sql`jsonb_set(jsonb_set(jsonb_set(${members.externalRefs} - 'teycaBalance', '{teycaBalances}', coalesce(${members.externalRefs}->'teycaBalances', '{}'::jsonb), true), '{teycaClosedAt}', coalesce(${members.externalRefs}->'teycaClosedAt', '{}'::jsonb), true), array['teycaClosedAt', ${userId}]::text[], ${JSON.stringify(closedAt)}::jsonb, true) #- array['teycaBalances', ${userId}]::text[]`,
      })
      .where(eq(members.id, memberId));
  }

  private async mustTenant(slug: string): Promise<TenantRef> {
    const [tenant] = await this.db
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.slug, slug))
      .limit(1);
    if (!tenant) throw new ConflictException(`Неизвестная сеть ${slug}`);
    return tenant;
  }
}
