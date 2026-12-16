import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import {
  accounts,
  members,
  outboxEvents,
  systemChecks,
  systemSettings,
  tenants as tenantsTable,
} from '../database/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import {
  hasMoyskladToken,
  MoySkladClient,
} from '../imports/moysklad.client.js';
import { MEMBER_MOYSKLAD_SYNC_EVENT } from '../imports/moysklad-counterparty-sync.service.js';
import { MOYSKLAD_DISCOUNT_APPLY_EVENT } from '../imports/moysklad-discount.service.js';
import {
  TEYCA_LAST_SYNC_KEY,
  TeycaSyncService,
  type TeycaSyncReport,
} from '../integrations/teyca/teyca-sync.service.js';

const MIRROR_REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface MembersReadiness {
  total: number;
  /** Связаны с контрагентом МойСклада — только их продажи начисляются. */
  withMsCounterparty: number;
  /** Цель к cutover: 0 — чеки несвязанных участников будут пропущены. */
  withoutMsCounterparty: number;
  /** До 5 телефонов для диагностики (полный список даёт backfill-отчёт). */
  withoutSamples: string[];
  /** Идентификаторы контрагентов, связанные более чем с одним участником. */
  duplicateMsCounterparty: number;
  /** Окончательно failed события member.sync_moysklad этой сети. */
  failedMoyskladSync: number;
  /** Скидки, которые не удалось применить после всех автоматических попыток. */
  failedDiscountSync: number;
}

export interface StoresReadiness {
  /** Задана, когда обход МойСклада невозможен (нет токена сети). */
  unavailableReason?: string;
  /** Все склады аккаунта МойСклад, включая архивные. */
  moyskladTotal: number;
  skippedArchived: number;
  /** Найдены в stores по external_id. */
  mapped: number;
  /** Склады МойСклад без stores.external_id — продажи с них пропускаются. */
  unmapped: { id: string; name: string }[];
}

export interface MirrorReadiness {
  /** Ключ Тейки задан (сеть вообще переносится через зеркало). */
  configured: boolean;
  /** Зеркало включено (до cutover). После cutover — false, дрейф ожидаем. */
  enabled: boolean;
  /** Последний отчёт прохода из system_settings (null — проходов не было). */
  lastSyncReport: TeycaSyncReport | null;
  /** Карты Тейки, одновременно записанные более чем на одного участника. */
  duplicateTeycaCards: number;
  /** Расхождение Σ зеркала teycaBalances с балансами счетов (read-only). */
  drift: {
    checked: number;
    mismatchCount: number;
    mirrorSum: number;
    balanceSum: number;
  };
}

export interface LedgerReadiness {
  accountsChecked: number;
  mismatchCount: number;
  lotsMismatchCount: number;
}

export interface NightlyCheckReadiness {
  ok: boolean;
  ranAt: string;
  mismatchCount: number;
  lotsMismatchCount: number;
}

export interface TenantReadiness {
  tenantId: string;
  slug: string;
  members: MembersReadiness;
  stores: StoresReadiness;
  mirror: MirrorReadiness;
  ledger: LedgerReadiness;
  /** Последняя ночная сверка ledger (04:00). Информационно, не блокер. */
  lastNightlyCheck: NightlyCheckReadiness | null;
  /** true, когда blockers пуст. */
  ready: boolean;
  /** Человекочитаемые причины неготовности к переключению. */
  blockers: string[];
}

export interface ReadinessReport {
  generatedAt: string;
  tenants: TenantReadiness[];
}

/**
 * Cutover readiness (ADR 0013, план перехода ПроХука с Тейки): агрегирует
 * проверки, от которых зависит безопасное переключение, в один отчёт —
 * чтобы день X начинался с формального «зелёного», а не с ручных запросов:
 *  - участники без msCounterpartyId → их продажи poller пропустит;
 *  - склады МойСклад без stores.external_id → чеки «store not mapped»;
 *  - свежесть зеркала Тейки и дрейф балансов — финальный прогон должен
 *    сойтись (дрейм проверяется только пока зеркало включено: после
 *    cutover балансы Лои законно уходят от замороженного зеркала);
 *  - reconciliation ledger — балансы = Σ проводок = Σ лотов.
 */
@Injectable()
export class CutoverReadinessService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly teycaSync: TeycaSyncService,
    private readonly ledger: LedgerService,
  ) {}

  async buildFor(options: {
    requestedTenantId?: string;
    actorTenantId: string | null;
  }): Promise<ReadinessReport> {
    let targets: { id: string; slug: string }[];
    if (options.requestedTenantId) {
      const [tenant] = await this.db
        .select({ id: tenantsTable.id, slug: tenantsTable.slug })
        .from(tenantsTable)
        .where(eq(tenantsTable.id, options.requestedTenantId))
        .limit(1);
      targets = tenant ? [tenant] : [];
    } else if (options.actorTenantId) {
      const [tenant] = await this.db
        .select({ id: tenantsTable.id, slug: tenantsTable.slug })
        .from(tenantsTable)
        .where(eq(tenantsTable.id, options.actorTenantId))
        .limit(1);
      targets = tenant ? [tenant] : [];
    } else {
      // Super admin без сети — снимок по всем активным.
      targets = await this.db
        .select({ id: tenantsTable.id, slug: tenantsTable.slug })
        .from(tenantsTable)
        .where(eq(tenantsTable.status, 'active'));
    }
    return this.build(targets);
  }

  async build(
    targets: { id: string; slug: string }[],
  ): Promise<ReadinessReport> {
    const reports: TenantReadiness[] = [];
    for (const target of targets) {
      reports.push(await this.forTenant(target));
    }
    return { generatedAt: new Date().toISOString(), tenants: reports };
  }

  async forTenant(tenant: {
    id: string;
    slug: string;
  }): Promise<TenantReadiness> {
    const blockers: string[] = [];

    const membersReady = await this.checkMembers(tenant, blockers);
    const storesReady = await this.checkStores(tenant, blockers);
    const mirrorReady = await this.checkMirror(tenant, blockers);
    const ledgerReady = await this.checkLedger(tenant, blockers);
    const lastNightlyCheck = await this.lastNightlyCheck(tenant.id);

    return {
      tenantId: tenant.id,
      slug: tenant.slug,
      members: membersReady,
      stores: storesReady,
      mirror: mirrorReady,
      ledger: ledgerReady,
      lastNightlyCheck,
      ready: blockers.length === 0,
      blockers,
    };
  }

  /** Latest stored result of the nightly ledger reconciliation, if any. */
  private async lastNightlyCheck(
    tenantId: string,
  ): Promise<NightlyCheckReadiness | null> {
    const [row] = await this.db
      .select({
        ok: systemChecks.ok,
        details: systemChecks.details,
        ranAt: systemChecks.ranAt,
      })
      .from(systemChecks)
      .where(
        and(
          eq(systemChecks.tenantId, tenantId),
          eq(systemChecks.kind, 'ledger_reconciliation'),
        ),
      )
      .orderBy(sql`${systemChecks.ranAt} desc`)
      .limit(1);
    if (!row) return null;
    const details = row.details as {
      mismatchCount?: number;
      lotsMismatchCount?: number;
    };
    return {
      ok: row.ok,
      ranAt: row.ranAt.toISOString(),
      mismatchCount: details.mismatchCount ?? 0,
      lotsMismatchCount: details.lotsMismatchCount ?? 0,
    };
  }

  private async checkMembers(
    tenant: { id: string; slug: string },
    blockers: string[],
  ): Promise<MembersReadiness> {
    const [row] = await this.db
      .select({
        total: sql<number>`count(*)::int`,
        linked: sql<number>`count(*) filter (where ${members.externalRefs} ? 'msCounterpartyId')::int`,
      })
      .from(members)
      .where(eq(members.tenantId, tenant.id));
    const total = row?.total ?? 0;
    const linked = row?.linked ?? 0;
    const without = total - linked;
    if (without > 0) {
      blockers.push(
        `${without} участников без msCounterpartyId — их продажи не начислятся (прогоните backfill)`,
      );
    }
    const duplicateResult = (await this.db.execute(sql`
      select count(*)::int as count from (
        select external_refs->>'msCounterpartyId' as ms_id
        from members
        where tenant_id = ${tenant.id} and external_refs ? 'msCounterpartyId'
        group by 1 having count(*) > 1
      ) duplicates
    `)) as unknown as { rows?: { count: number }[] } | { count: number }[];
    const duplicateRows = Array.isArray(duplicateResult)
      ? duplicateResult
      : (duplicateResult.rows ?? []);
    const duplicateMsCounterparty = duplicateRows[0]?.count ?? 0;
    if (duplicateMsCounterparty > 0) {
      blockers.push(
        `Дубли msCounterpartyId: ${duplicateMsCounterparty} — один контрагент связан с несколькими участниками, разберите вручную`,
      );
    }
    const [failedSync] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.eventType, MEMBER_MOYSKLAD_SYNC_EVENT),
          eq(outboxEvents.status, 'failed'),
          sql`${outboxEvents.payload}->>'tenantId' = ${tenant.id}`,
        ),
      );
    const failedMoyskladSync = failedSync?.count ?? 0;
    if (failedMoyskladSync > 0) {
      blockers.push(
        `Есть failed outbox-события member.sync_moysklad: ${failedMoyskladSync} — контрагенты не синхронизированы`,
      );
    }
    const [failedDiscount] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.eventType, MOYSKLAD_DISCOUNT_APPLY_EVENT),
          eq(outboxEvents.status, 'failed'),
          sql`${outboxEvents.payload}->>'tenantId' = ${tenant.id}`,
        ),
      );
    const failedDiscountSync = failedDiscount?.count ?? 0;
    if (failedDiscountSync > 0) {
      blockers.push(
        `Есть failed доставки скидок: ${failedDiscountSync} — чеки ждут ручного повтора`,
      );
    }
    const samples = await this.db
      .select({ phone: members.phone })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenant.id),
          sql`not (${members.externalRefs} ? 'msCounterpartyId')`,
        ),
      )
      .limit(5);
    return {
      total,
      withMsCounterparty: linked,
      withoutMsCounterparty: without,
      // Anonymized members have no phone and are never MoySklad-sync targets.
      withoutSamples: samples.flatMap((s) =>
        s.phone === null ? [] : [s.phone],
      ),
      duplicateMsCounterparty,
      failedMoyskladSync,
      failedDiscountSync,
    };
  }

  private async checkStores(
    tenant: { id: string; slug: string },
    blockers: string[],
  ): Promise<StoresReadiness> {
    if (!hasMoyskladToken(tenant.slug)) {
      blockers.push(
        `Не задан токен МойСклад для ${tenant.slug} — начисления по чекам невозможны`,
      );
      return {
        unavailableReason: 'МойСклад token is not configured',
        moyskladTotal: 0,
        skippedArchived: 0,
        mapped: 0,
        unmapped: [],
      };
    }
    const known = (await this.db.execute(sql`
      select coalesce(array_agg(external_id::text), '{}') as ids
      from stores
      where tenant_id = ${tenant.id} and external_id is not null
    `)) as unknown as { rows?: { ids: string[] }[] } | { ids: string[] }[];
    // postgres.js отдаёт результат массивом; pg-совместимая обёртка — в .rows.
    const knownRows = Array.isArray(known) ? known : (known.rows ?? []);
    const knownIds = new Set<string>(knownRows[0]?.ids ?? []);

    const readiness: StoresReadiness = {
      moyskladTotal: 0,
      skippedArchived: 0,
      mapped: 0,
      unmapped: [],
    };
    for await (const row of this.moysklad.stores(tenant.slug)) {
      readiness.moyskladTotal += 1;
      if (row.archived) {
        readiness.skippedArchived += 1;
        continue;
      }
      if (knownIds.has(row.id)) {
        readiness.mapped += 1;
        continue;
      }
      readiness.unmapped.push({ id: row.id, name: row.name?.trim() || row.id });
    }
    if (readiness.unmapped.length > 0) {
      blockers.push(
        `Склады МойСклад без маппинга в stores: ${readiness.unmapped
          .map((s) => s.name)
          .slice(0, 5)
          .join(', ')} — запустите POST /v1/moysklad/stores/sync`,
      );
    }
    return readiness;
  }

  private async checkMirror(
    tenant: { id: string; slug: string },
    blockers: string[],
  ): Promise<MirrorReadiness> {
    // Teyca is ProHook's source only. Never inherit its global key/report or
    // mirror blockers into Bunker (whose source is MoySklad bonusPoints).
    if (tenant.slug !== 'prohook') {
      return {
        configured: false,
        enabled: false,
        lastSyncReport: null,
        duplicateTeycaCards: 0,
        drift: { checked: 0, mismatchCount: 0, mirrorSum: 0, balanceSum: 0 },
      };
    }
    const configured = this.teycaSync.configured;
    const enabled = this.teycaSync.enabled;

    const [setting] = await this.db
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, TEYCA_LAST_SYNC_KEY))
      .limit(1);
    const lastSyncReport = (setting?.value ?? null) as TeycaSyncReport | null;

    const [driftRow] = await this.db
      .select({
        checked: sql<number>`count(*)::int`,
        mismatchCount: sql<number>`count(*) filter (
          where coalesce((select sum(v::numeric) from jsonb_each_text(${members.externalRefs} -> 'teycaBalances') as t(k, v)), 0)::int <> ${accounts.balancePoints}
        )::int`,
        mirrorSum: sql<number>`coalesce(sum((select sum(v::numeric) from jsonb_each_text(${members.externalRefs} -> 'teycaBalances') as t(k, v))), 0)`,
        balanceSum: sql<number>`coalesce(sum(${accounts.balancePoints}), 0)`,
      })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(members.tenantId, tenant.id),
          sql`${members.externalRefs} ? 'teycaBalances'`,
        ),
      );
    const drift = {
      checked: driftRow?.checked ?? 0,
      mismatchCount: driftRow?.mismatchCount ?? 0,
      mirrorSum: Math.round(Number(driftRow?.mirrorSum ?? 0)),
      balanceSum: Math.round(Number(driftRow?.balanceSum ?? 0)),
    };
    const duplicateResult = (await this.db.execute(sql`
      with card_owners as (
        select m.id as member_id, k.card_id
        from members m
        cross join lateral jsonb_object_keys(m.external_refs->'teycaBalances') as k(card_id)
        where m.tenant_id = ${tenant.id}
        union
        select m.id, m.external_refs->>'teycaUserId'
        from members m
        where m.tenant_id = ${tenant.id}
          and m.external_refs ? 'teycaUserId'
          and m.external_refs ? 'teycaBalance'
      ), duplicates as (
        select card_id from card_owners group by card_id having count(distinct member_id) > 1
      )
      select count(*)::int as count from duplicates
    `)) as unknown as { rows?: { count: number }[] } | { count: number }[];
    const duplicateRows = Array.isArray(duplicateResult)
      ? duplicateResult
      : (duplicateResult.rows ?? []);
    const duplicateTeycaCards = duplicateRows[0]?.count ?? 0;
    if (duplicateTeycaCards > 0) {
      blockers.push(
        `Дубли карт Тейки: ${duplicateTeycaCards} — одна карта записана на нескольких участников, разберите до переключения`,
      );
    }

    if (configured && enabled) {
      if (!lastSyncReport) {
        blockers.push(
          'Ни одного прохода зеркала Тейки — запустите POST /v1/teyca/sync',
        );
      } else {
        // Reports written before completeness tracking are intentionally unproven.
        if (lastSyncReport.complete !== true) {
          blockers.push(
            'Последний проход зеркала Тейки неполный или сохранён старой версией — нужен полный прогон',
          );
        }
        const duplicateSourceCards =
          (lastSyncReport as TeycaSyncReport & { duplicateCards?: number })
            .duplicateCards ?? 0;
        if (duplicateSourceCards > 0) {
          blockers.push(
            `Обнаружено дубликатов карт в источнике Тейки: ${duplicateSourceCards} — перенос требует ручной дедупликации`,
          );
        }
        const ranAtMs = Date.parse(lastSyncReport.ranAt);
        if (
          !Number.isFinite(ranAtMs) ||
          Date.now() - ranAtMs > MIRROR_REPORT_MAX_AGE_MS
        ) {
          blockers.push(
            'Последний отчёт зеркала Тейки устарел — нужен новый полный прогон перед переключением',
          );
        }
        if (lastSyncReport.errors > 0) {
          blockers.push(
            `Последний проход зеркала завершился с ${lastSyncReport.errors} ошибками — повторите синк`,
          );
        }
        if (lastSyncReport.skippedPhone > 0) {
          blockers.push(
            `Пропущено ${lastSyncReport.skippedPhone} карт с некорректным телефоном — перенос неполный`,
          );
        }
        if ((lastSyncReport.invalidBonus ?? 0) > 0) {
          blockers.push(
            `Пропущено ${lastSyncReport.invalidBonus} карт с некорректным бонусом — они в карантине, перенос неполный`,
          );
        }
        if (lastSyncReport.passes === 0 || drift.checked === 0) {
          blockers.push(
            'Последний проход показывает, что зеркало Тейки пусто — перенос не подтверждён',
          );
        }
        if (drift.mismatchCount > 0) {
          blockers.push(
            `Дрейф зеркала Тейки: ${drift.mismatchCount} счетов расходятся с teycaBalances (Σ ${drift.mirrorSum} против ${drift.balanceSum}) — повторите синк`,
          );
        }
      }
    }
    return { configured, enabled, lastSyncReport, duplicateTeycaCards, drift };
  }

  private async checkLedger(
    tenant: { id: string; slug: string },
    blockers: string[],
  ): Promise<LedgerReadiness> {
    const reconciliation = await this.ledger.reconciliation(tenant.id);
    if (
      reconciliation.mismatchCount > 0 ||
      reconciliation.lotsMismatchCount > 0
    ) {
      blockers.push(
        `Reconciliation расходится: ${reconciliation.mismatchCount} счетов ≠ Σ проводок, ` +
          `${reconciliation.lotsMismatchCount} ≠ Σ лотов — разберитесь до переключения`,
      );
    }
    return {
      accountsChecked: reconciliation.accountsChecked,
      mismatchCount: reconciliation.mismatchCount,
      lotsMismatchCount: reconciliation.lotsMismatchCount,
    };
  }
}
