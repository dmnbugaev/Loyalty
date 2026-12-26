import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import {
  isLoyaltyApiTenant,
  isPartiallyCutOverTenant,
  loyaltyApiIntakeExcludedStores,
} from '../loyalty-api/loyalty-api.flags.js';
import {
  accounts,
  members,
  purchases,
  stores,
  tenants,
} from '../database/schema.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ImportService } from './import.service.js';
import { MoyskladCatalogService } from './moysklad-catalog.service.js';
import {
  DiscountApplyError,
  MOYSKLAD_DISCOUNT_APPLY_EVENT,
  MoyskladDiscountService,
} from './moysklad-discount.service.js';
import {
  MOYSKLAD_REDEMPTION_APPLY_EVENT,
  MoyskladRedemptionService,
} from './moysklad-redemption.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import {
  linkMsCounterpartyAutoTx,
} from './ms-counterparty-link.js';
import { claimReturnCompensation } from './return-compensation-claim.js';
import {
  counterpartyPhoneDigits,
  MoySkladClient,
  toCatalogProduct,
  type MsCounterparty,
  type MsSaleDocument,
} from './moysklad.client.js';
import {
  needsReceiptPositions,
} from '../promotions/promotion-position-probe.js';
import type { ReceiptItem } from '../promotions/promotion-conditions.js';

interface WebhookEvent {
  entity: string;
  id: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE';
}

export interface WebhookReport {
  received: number;
  processed: number;
  skipped: number;
  errors: number;
  details: string[];
}

/**
 * Retryable intake condition (store not mapped, account missing, member
 * resolution lag after a valid bonus-program counterparty): NOT a terminal
 * skip. The poller counts the throw as a row error and holds the cursor, so
 * the document is retried after the configuration/state is fixed; the
 * webhook report surfaces it in `errors` instead of a silent `skipped`.
 */
export class RetryableSyncError extends Error {}

/**
 * Incoming MoySklad webhooks (ADR 0008). MoySklad notifies with entity
 * metadata only, so every event is followed by a pull of the full object.
 * Registrations create members automatically (the flow Teyka provided);
 * sales accrue points with the receipt id as the idempotency anchor —
 * replayed notifications never double-accrue.
 */
type DiscountRetryPayload = {
  tenantId: string;
  slug: string;
  entity: 'demand' | 'retaildemand';
  docId: string;
  storeId: string;
  promotionIds: string[];
};

type RedemptionRetryPayload = {
  tenantId: string;
  slug: string;
  entity: 'demand' | 'retaildemand';
  docId: string;
  storeId: string;
};

@Injectable()
export class MoyskladWebhookService implements OnModuleInit {
  private readonly logger = new Logger(MoyskladWebhookService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly moysklad: MoySkladClient,
    private readonly imports: ImportService,
    private readonly catalog: MoyskladCatalogService,
    private readonly ledger: LedgerService,
    private readonly discount: MoyskladDiscountService,
    private readonly redemption: MoyskladRedemptionService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.outbox.registerHandler(
      MOYSKLAD_DISCOUNT_APPLY_EVENT,
      (payload, context) =>
        this.retryDiscount(
          payload as unknown as DiscountRetryPayload,
          context.attempt,
        ),
    );
    this.outbox.registerHandler(
      MOYSKLAD_REDEMPTION_APPLY_EVENT,
      (payload, context) =>
        this.retryRedemption(
          payload as unknown as RedemptionRetryPayload,
          context.attempt,
        ),
    );
  }

  private async retryDiscount(
    payload: DiscountRetryPayload,
    attempt: number,
  ): Promise<void> {
    const doc = await this.moysklad.saleDocumentById(
      payload.slug,
      payload.entity,
      payload.docId,
    );
    if (!doc) return;
    await this.syncSaleDoc(
      { id: payload.tenantId, slug: payload.slug },
      payload.entity,
      doc,
      attempt,
    );
  }

  /** Redemption-discount retry (ADR 0027): mirrors the promotion retry. */
  private async retryRedemption(
    payload: RedemptionRetryPayload,
    attempt: number,
  ): Promise<void> {
    const doc = await this.moysklad.saleDocumentById(
      payload.slug,
      payload.entity,
      payload.docId,
    );
    if (!doc) return;
    await this.syncSaleDoc(
      { id: payload.tenantId, slug: payload.slug },
      payload.entity,
      doc,
      attempt,
    );
  }
  async resolveTenant(secret: string): Promise<{ id: string; slug: string }> {
    const active = await this.db
      .select({ id: tenants.id, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.status, 'active'));
    for (const tenant of active) {
      const name = `MOYSKLAD_WEBHOOK_SECRET_${tenant.slug.toUpperCase().replace(/-/g, '_')}`;
      const expected = process.env[name];
      if (expected && secretsEqual(secret, expected)) return tenant;
    }
    throw new NotFoundException('Unknown webhook target');
  }

  /**
   * Parses the notification body. MoySklad sends a bare array of events
   * ({meta: {type, href}, action}); a wrapped {events: [...]} shape is
   * accepted too, in case of a proxy in front.
   */
  parseEvents(body: unknown): WebhookEvent[] {
    const raw = (
      Array.isArray(body)
        ? body
        : Array.isArray((body as { events?: unknown[] })?.events)
          ? (body as { events: unknown[] }).events
          : []
    ) as { meta?: { type?: string; href?: string }; action?: string }[];

    const events: WebhookEvent[] = [];
    for (const item of raw) {
      const entity = item?.meta?.type;
      const id = uuidFromHref(item?.meta?.href);
      const action = item?.action;
      if (!entity || !id || !action) continue;
      events.push({
        entity,
        id,
        action:
          action === 'CREATE'
            ? 'CREATE'
            : action === 'DELETE'
              ? 'DELETE'
              : 'UPDATE',
      });
    }
    return events;
  }

  async handle(
    tenant: { id: string; slug: string },
    events: WebhookEvent[],
  ): Promise<WebhookReport> {
    const report: WebhookReport = {
      received: events.length,
      processed: 0,
      skipped: 0,
      errors: 0,
      details: [],
    };
    for (const event of events) {
      try {
        const outcome = await this.dispatch(tenant, event);
        if (outcome.startsWith('skipped')) {
          report.skipped += 1;
        } else {
          report.processed += 1;
        }
        report.details.push(`${event.entity}/${event.action}: ${outcome}`);
      } catch (error) {
        report.errors += 1;
        const message = error instanceof Error ? error.message : 'unknown';
        report.details.push(
          `${event.entity}/${event.action}: error: ${message}`,
        );
        this.logger.warn(
          `webhook ${tenant.slug} ${event.entity} ${event.id}: ${message}`,
        );
      }
    }
    return report;
  }

  private async dispatch(
    tenant: { id: string; slug: string },
    event: WebhookEvent,
  ): Promise<string> {
    if (event.action === 'DELETE')
      return 'skipped (deletions are archived on sync)';

    if (event.entity === 'counterparty')
      return this.onCounterparty(tenant, event.id);
    if (event.entity === 'product' || event.entity === 'variant') {
      return this.onProduct(tenant, event.id);
    }
    if (event.entity === 'demand' || event.entity === 'retaildemand') {
      // The MoySklad POS finalizes these receipts through our Loyalty API
      // (ms-loyalty endpoints) — the webhook accrual/patch would double-count.
      // A partial cutover keeps the legacy intake alive: syncSaleDoc skips
      // only the stores actually running the new POS.
      if (
        isLoyaltyApiTenant(tenant.slug) &&
        !isPartiallyCutOverTenant(tenant.slug)
      )
        return 'skipped (handled by LoyaltyAPI)';
      return this.onSale(tenant, event.entity, event.id);
    }
    if (event.entity === 'retailsalesreturn') {
      if (
        isLoyaltyApiTenant(tenant.slug) &&
        !isPartiallyCutOverTenant(tenant.slug)
      )
        return 'skipped (handled by LoyaltyAPI)';
      return this.onSalesReturn(tenant, event.id);
    }
    return `skipped (unsupported entity ${event.entity})`;
  }

  /** Counterparty in the bonus program → a Loya member, once (ADR 0008). */
  async onCounterparty(
    tenant: { id: string; slug: string },
    id: string,
  ): Promise<string> {
    const row = await this.moysklad.counterpartyById(tenant.slug, id);
    if (!row) return 'skipped (counterparty disappeared)';
    return this.syncCounterpartyRow(tenant, row);
  }

  /**
   * Counterparty row → member. Shared by the webhook follow-up pull and the
   * poller (which already holds the full row from the list walk).
   */
  async syncCounterpartyRow(
    tenant: { id: string; slug: string },
    row: MsCounterparty,
  ): Promise<string> {
    if (!row.bonusProgram) return 'skipped (not in the bonus program)';

    const phone = (row.actualMobilePhone ?? row.phone ?? '').trim();
    if (!phone) return 'skipped (no phone)';
    const [lastName, ...first] = (row.name ?? '').split(' ');
    const result = await this.imports.importOneCounterparty(tenant.id, {
      phone,
      balance: 0,
      lastName: lastName || null,
      firstName: first.join(' ') || null,
      middleName: null,
      externalRefs: { msCounterpartyId: row.id },
      raw: row as unknown as Record<string, unknown>,
    });
    if (result.outcome === 'conflict') {
      // Телефон/msCounterpartyId уже принадлежит другой записи — ручное
      // разрешение (дубль контрагента/участника). Ретраибельно: poller
      // держит курсор, вебхук считает в errors — никогда не clean skip.
      throw new RetryableSyncError(
        `sync ${tenant.slug}: counterparty ${row.id} conflicts with member ${result.memberId} (manual resolution needed)`,
      );
    }
    return result.outcome === 'imported'
      ? `member ${result.memberId} registered`
      : 'skipped (exists)';
  }

  async onProduct(
    tenant: { id: string; slug: string },
    id: string,
  ): Promise<string> {
    const row = await this.moysklad.productById(tenant.slug, id);
    if (!row) return 'skipped (product disappeared)';
    const outcome = await this.catalog.upsertOne(
      tenant.id,
      toCatalogProduct(row),
    );
    return `product ${outcome}`;
  }

  /**
   * Sale with a counterparty from our network → accrual. The MoySklad
   * document id anchors idempotency: replayed notifications and repeated
   * documents accrue once. Bonus spending is NOT auto-redeemed here — the
   * member confirms redemptions with a code, as before (ADR 0008).
   */
  async onSale(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    id: string,
  ): Promise<string> {
    const doc = await this.moysklad.saleDocumentById(tenant.slug, entity, id);
    if (!doc) return 'skipped (document disappeared)';
    return this.syncSaleDoc(tenant, entity, doc);
  }

  /**
   * Retail return (17.12 приёмка): a conducted retailsalesreturn whose sum
   * matches exactly one MoySklad-accrued receipt of the member reverses
   * that receipt's ledger effect — the cashback and the returned-to-balance
   * points of the bound redemption — via the same refundPurchase machinery
   * the ops refund flow uses. MoySklad's retailsalesreturn carries NO base
   * demand link in the API (verified 17.12: the field is silently dropped
   * on create and absent from reads), so the receipt is resolved through
   * the member by exact sum within 30 days; zero or several candidates and
   * partial sums land in the audit (return.unhandled) for the manual ops
   * refund flow — never a guess.
   * The return document id anchors idempotency: replayed notifications skip.
   */
  async onSalesReturn(
    tenant: { id: string; slug: string },
    id: string,
    doc?: MsSaleDocument,
  ): Promise<string> {
    const row =
      doc ??
      (await this.moysklad.salesReturnById(tenant.slug, id));
    const returnId = row?.id || uuidFromHref(row?.meta?.href) || id;
    if (!row) return 'skipped (return document disappeared)';
    if (row.applicable === false)
      return 'skipped (return is not applied)';
    const sum = Math.round(Number(row.sum ?? 0));
    if (sum <= 0) return 'skipped (return has zero sum)';

    const storeUuid = uuidFromHref(row.store?.meta?.href);
    if (storeUuid) {
      const [store] = await this.db
        .select({ id: stores.id, status: stores.status })
        .from(stores)
        .where(
          and(eq(stores.tenantId, tenant.id), eq(stores.externalId, storeUuid)),
        )
        .limit(1);
      if (!store || store.status !== 'active')
        return 'skipped (return of a receipt on an unmapped or closed store)';
    }

    // The member scopes the receipt search — without it the return cannot
    // be bound safely and lands in the audit for the manual flow.
    const agentUuid = uuidFromHref(row.agent?.meta?.href);
    let member = agentUuid
      ? await this.resolveMemberForSale(tenant.id, agentUuid, '')
      : undefined;
    if (!member && agentUuid) {
      const cp = await this.moysklad.counterpartyById(tenant.slug, agentUuid);
      const digits = cp ? counterpartyPhoneDigits(cp) : '';
      if (cp && digits) {
        member = await this.resolveMemberForSale(tenant.id, agentUuid, digits);
        if (member?.needsLink) {
          const candidate = member;
          await this.db.transaction((tx) =>
            linkMsCounterpartyAutoTx(tx, tenant.id, candidate.id, agentUuid),
          );
        }
      }
    }
    if (!member) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'return.unhandled',
        entityType: 'retailsalesreturn',
        entityId: returnId,
        eventKey: `return.unhandled:${returnId}`,
        details: {
          reason: 'return agent resolves to no Loya member',
          agentId: agentUuid,
          sum,
        },
      });
      return 'skipped (return agent is not a Loya member)';
    }
    const [account] = await this.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.memberId, member.id))
      .limit(1);
    if (!account) return 'skipped (member has no account)';
    const memberId = member.id;

    // Candidate receipts: full-return binding requires the return sum to
    // match exactly one MoySklad-accrued receipt of this member within the
    // last 30 days that still has its full un-refunded headroom. Partial
    // return sums never match exactly — they land in the audit for the
    // manual ops refund flow (MoySklad return documents carry no base-sale
    // reference, so guessing a partial match would be unsafe).
    const candidates = await this.db
      .select({
        id: purchases.id,
        amountMinor: purchases.amountMinor,
        externalRef: purchases.externalRef,
        purchasedAt: purchases.purchasedAt,
        refunded: sql<number>`coalesce((
          select sum(pr.amount_minor) from purchase_refunds pr
          where pr.purchase_id = ${purchases.id}
        ), 0)::bigint`,
      })
      .from(purchases)
      .where(
        and(
          eq(purchases.tenantId, tenant.id),
          eq(purchases.memberId, memberId),
          sql`(${purchases.externalRef} like ${"ms:retaildemand:%"} or ${purchases.externalRef} like ${"ms:demand:%"})`,
          sql`${purchases.purchasedAt} > now() - make_interval(days => 30)`,
        ),
      )
      .orderBy(sql`${purchases.purchasedAt} desc`);
    const applicable = candidates.filter(
      (row) =>
        Number(row.amountMinor) === sum && Number(row.refunded) === 0,
    );
    if (applicable.length !== 1) {
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'return.unhandled',
        entityType: 'retailsalesreturn',
        entityId: returnId,
        eventKey: `return.unhandled:${returnId}`,
        details: {
          reason: `expected exactly one receipt with the exact return sum, found ${applicable.length}`,
          memberId,
          sum,
          candidates: candidates.slice(0, 10).map((row) => ({
            purchaseId: row.id,
            externalRef: row.externalRef,
            amountMinor: Number(row.amountMinor),
            refundedMinor: Number(row.refunded),
            purchasedAt: row.purchasedAt,
          })),
        },
      });
      return `skipped (${applicable.length} receipts match the return sum — manual refund flow applies)`;
    }
    const purchase = applicable[0]!;
    const refundAmount = sum;

    // The POS may be finalizing the same return through the LoyaltyAPI
    // endpoint right now: whoever claims the return id first compensates,
    // the loser skips — otherwise points would reverse twice (and this
    // legacy matcher can even pick a different old receipt of the same
    // exact sum).
    if (
      !(await claimReturnCompensation(this.db, tenant.id, returnId, 'legacy_webhook'))
    ) {
      return 'skipped (return already claimed by the LoyaltyAPI endpoint)';
    }

    try {
      const refund = await this.ledger.refundPurchase(purchase.id, {
        employeeId: null,
        amountMinor: refundAmount,
        reason: `Возврат чека МойСклад ${row.name ?? returnId}`,
        source: 'admin_panel',
      });
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'return.compensated',
        entityType: 'retailsalesreturn',
        entityId: returnId,
        details: {
          purchaseId: purchase.id,
          purchaseExternalRef: purchase.externalRef,
          returnSumMinor: sum,
          refundedMinor: refund.refund.amountMinor,
          pointsReturned: refund.refund.pointsReturned,
          pointsReversed: refund.refund.pointsReversed,
          memberId,
        },
      });
      this.logger.log(
        `return ${tenant.slug}: ${returnId} compensated ${refund.refund.pointsReturned} pts returned, ${refund.refund.pointsReversed} pts reversed`,
      );
      return `return compensated (${refund.refund.pointsReturned} returned, ${refund.refund.pointsReversed} reversed)`;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown';
      // An over-refund conflict on a replayed return is the same terminal
      // state as the replay guard — never wedge the poller cursor on it.
      if (/уже полностью возвращён|можно вернуть ещё/i.test(message)) {
        return 'skipped (return already compensated)';
      }
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: 'return.failed',
        entityType: 'retailsalesreturn',
        entityId: returnId,
        details: {
          purchaseId: purchase.id,
          error: message.slice(0, 500),
          retryScheduled: true,
        },
      });
      throw new RetryableSyncError(
        `return ${tenant.slug} ${returnId} requires retry: ${message}`,
      );
    }
  }

  /**
   * Sale document row → accrual. Shared by the webhook follow-up pull and
   * the poller (which walks documents with updatedFrom and passes rows
   * directly). The MoySklad document id anchors idempotency: replayed
   * notifications and repeated documents accrue once.
   */
  async syncSaleDoc(
    tenant: { id: string; slug: string },
    entity: 'demand' | 'retaildemand',
    doc: MsSaleDocument,
    attempt = 0,
  ): Promise<string> {
    const id = doc.id || uuidFromHref(doc.meta?.href);
    if (!id) return 'skipped (no document id)';
    const sum = Math.round(Number(doc.sum ?? 0));
    if (sum <= 0) return 'skipped (zero sum)';

    const storeUuid = uuidFromHref(doc.store?.meta?.href);
    if (!storeUuid) return 'skipped (no store on the document)';
    const [store] = await this.db
      .select({ id: stores.id, status: stores.status })
      .from(stores)
      .where(
        and(eq(stores.tenantId, tenant.id), eq(stores.externalId, storeUuid)),
      )
      .limit(1);
    if (!store) {
      // Маппинг складов — конфигурация, её чинят (stores/sync, ручная
      // привязка): документ обязан дождаться ретрая, а не потеряться skip'ом.
      throw new RetryableSyncError(
        `sync ${tenant.slug}: store ${storeUuid} not mapped to Loya`,
      );
    }
    if (store.status !== 'active') {
      // Закрытый склад (РЦ, «Брак», «САМОВЫВОЗ»…) — не розничная точка, по
      // политике начислений там нет (ADR 0027-хвост): терминальный skip.
      // Ретрай здесь — дедлок курсора poller'а: окно не двигается, пока в
      // нём есть вечно падающий документ.
      return 'skipped (store is closed — internal warehouse sales do not accrue)';
    }
    if (loyaltyApiIntakeExcludedStores().has(storeUuid.toLowerCase())) {
      // Точка переведена на LoyaltyAPI-кассу: её чеки финализируются через
      // POST /v1/ms-loyalty/:tenant/retaildemand (тот же магазин может
      // пробивать чеки без покупателя мимо API — начисление по ним не
      // положено, баг №6). Один гвард закрывает вебхук, poller и оба
      // outbox-ретрая: все они входят через syncSaleDoc.
      return 'skipped (store is on the Loyalty API cutover)';
    }

    const agentUuid = uuidFromHref(doc.agent?.meta?.href);
    if (!agentUuid) return 'skipped (no counterparty on the document)';
    // Резолюция участника: связь/алиас по id контрагента, а для дублей-строк
    // (Тур Константин, Толстов Егор — касса создаёт новую строку при другом
    // формате телефона) — по нормализованным цифрам телефона с АВТОЛИНКОЙ:
    // основная ссылка, если свободна, иначе алиас (linkMsCounterpartyAutoTx
    // никогда не крадёт чужую связь). Контрагент дёргается только когда
    // участник не найден — экономим бюджет запросов аккаунта.
    let member = await this.resolveMemberForSale(tenant.id, agentUuid, '');
    if (!member) {
      const row = await this.moysklad.counterpartyById(tenant.slug, agentUuid);
      const digits = row ? counterpartyPhoneDigits(row) : '';
      if (row && digits) {
        member = await this.resolveMemberForSale(tenant.id, agentUuid, digits);
        if (member?.needsLink) {
          const candidate = member;
          await this.db.transaction((tx) =>
            linkMsCounterpartyAutoTx(tx, tenant.id, candidate.id, agentUuid),
          );
        }
      }
      if (!member) {
        // Продажа пришла раньше своего контрагента (переупорядочивание вебхуков
        // или строка старше курсора poller'а): гоняем тот же intake по флагу
        // бонусной программы/телефону, затем повторяем резолюцию один раз.
        // Не-бонусный/бестелефонный/исчезнувший контрагент — терминальный skip;
        // валидный контрагент, не резолвящийся в участника (гонка связи, дубль),
        // — ретраибельная ошибка, окно должно повториться.
        if (!row || !row.bonusProgram || !digits) {
          return 'skipped (counterparty is not a member)';
        }
        await this.syncCounterpartyRow(tenant, row);
        member = await this.resolveMemberForSale(tenant.id, agentUuid, digits);
        if (!member) {
          throw new RetryableSyncError(
            `sync ${tenant.slug}: counterparty ${agentUuid} is in the bonus program but resolves to no member`,
          );
        }
      }
    }

    const [account] = await this.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.memberId, member.id))
      .limit(1);
    if (!account) {
      // Аккаунт заводится вместе с участником; его отсутствие — чинимый
      // рассинхрон (незавершённый backfill), не повод терять продажу.
      throw new RetryableSyncError(
        `sync ${tenant.slug}: member ${member.id} has no account`,
      );
    }

    const parsedSaleAt = doc.moment ? new Date(doc.moment) : null;
    const saleAt =
      parsedSaleAt && !Number.isNaN(parsedSaleAt.getTime())
        ? parsedSaleAt
        : new Date();
    // Product-conditional promotions (ADR 0023) need the receipt lines even
    // when no discount promotion would fire — one extra GET, only when such
    // promotions are active.
    let items: ReceiptItem[] | null = null;
    if (await needsReceiptPositions(this.db, tenant.id, store.id, saleAt)) {
      const detailed = await this.moysklad.saleDocumentById(
        tenant.slug,
        entity,
        id,
        'expand=positions',
      );
      const positions = detailed?.positions?.rows ?? [];
      items = positions.flatMap((position) => {
        const assortmentId = uuidFromHref(position.assortment?.meta?.href);
        const quantity = Number(position.quantity ?? 0);
        return assortmentId && Number.isFinite(quantity) && quantity > 0
          ? [{ externalId: assortmentId, quantity }]
          : [];
      });
    }
    let effectiveSum = sum;
    try {
      const patch = await this.discount.applyForSaleDoc(
        tenant,
        entity,
        id,
        store.id,
        {
          saleAt,
          attempt,
          memberId: member.id,
        },
      );
      if (patch.updatedSumMinor && patch.updatedSumMinor > 0) {
        effectiveSum = patch.updatedSumMinor;
      }
    } catch (error) {
      const promotionIds =
        error instanceof DiscountApplyError
          ? error.promotions.map((promotion) => promotion.id)
          : [];
      await this.outbox.enqueue({
        eventType: MOYSKLAD_DISCOUNT_APPLY_EVENT,
        payload: {
          tenantId: tenant.id,
          slug: tenant.slug,
          entity,
          docId: id,
          storeId: store.id,
          promotionIds,
        },
        dedupeKey: `moysklad.discount:${tenant.id}:${entity}:${id}`,
      });
      void this.outbox.kick();
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.warn(
        `discount patch ${tenant.slug} ${entity}/${id} scheduled for retry: ${message}`,
      );
      throw new RetryableSyncError(
        `discount ${tenant.slug} ${entity}/${id} requires retry: ${message}`,
      );
    }

    // Redemption discount (ADR 0027): a confirmed, unbound redemption of
    // this member's account is patched into the receipt. Failures schedule a
    // retry and defer the accrual — points are already burned at OTP confirm,
    // so the member must not be charged the undiscounted price.
    let redemptionRequestId: string | null = null;
    try {
      const redemptionPatch = await this.redemption.applyForSaleDoc(
        tenant,
        entity,
        id,
        store.id,
        { accountId: account.id, memberId: member.id, saleAt },
      );
      if (redemptionPatch.updatedSumMinor && redemptionPatch.updatedSumMinor > 0) {
        effectiveSum = redemptionPatch.updatedSumMinor;
      }
      redemptionRequestId = redemptionPatch.redemptionRequestId;
    } catch (error) {
      await this.outbox.enqueue({
        eventType: MOYSKLAD_REDEMPTION_APPLY_EVENT,
        payload: {
          tenantId: tenant.id,
          slug: tenant.slug,
          entity,
          docId: id,
          storeId: store.id,
        },
        dedupeKey: `moysklad.redemption:${tenant.id}:${entity}:${id}`,
      });
      void this.outbox.kick();
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.warn(
        `redemption patch ${tenant.slug} ${entity}/${id} scheduled for retry: ${message}`,
      );
      throw new RetryableSyncError(
        `redemption ${tenant.slug} ${entity}/${id} requires retry: ${message}`,
      );
    }

    // The purchase + accrual — except when a redemption was patched into
    // the receipt: such a receipt earns nothing (ADR 0028), the ledger
    // records only the purchase and the redemption link. Same rule as the
    // LoyaltyAPI finalize, so the program behaves identically in both
    // channels.
    const result = await this.ledger.accrue({
      tenantId: tenant.id,
      accountId: account.id,
      memberId: member.id,
      storeId: store.id,
      employeeId: null,
      amountMinor: effectiveSum,
      externalRef: `ms:${entity}:${id}`,
      items,
      purchasedAt: saleAt,
      redemptionRequestId,
      skipAccrual: redemptionRequestId !== null,
      idempotencyKey: `moysklad:${entity}:${id}`,
      source: 'system',
    });
    if (result.replay) return 'skipped (already accrued)';
    if (redemptionRequestId !== null) {
      return 'recorded without accrual (redemption receipt, ADR 0028)';
    }
    return `accrued ${result.points}`;
  }

  /**
   * Member resolution for a sale document, one query: the primary link, an
   * alias (duplicate counterparty rows of the same person, ADR 0026-followup)
   * — or, when the counterparty's normalized phone matches a member, that
   * member as the self-heal candidate (Тур Константин, Толстов Егор: the
   * касса creates a new counterparty row when the phone format differs and
   * the sale would silently skip). needsLink = found by phone but not yet
   * linked to this counterparty id.
   */
  private async resolveMemberForSale(
    tenantId: string,
    msCounterpartyId: string,
    phoneDigits: string,
  ): Promise<{ id: string; needsLink: boolean } | undefined> {
    const [row] = await this.db
      .select({
        id: members.id,
        linked: sql<boolean>`(
          ${members.externalRefs}->>'msCounterpartyId' = ${msCounterpartyId}
          or jsonb_exists(
            coalesce(${members.externalRefs}->'msAliasCounterpartyIds', '[]'::jsonb),
            ${msCounterpartyId}
          )
        )`,
      })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenantId),
          sql`(
            ${members.externalRefs}->>'msCounterpartyId' = ${msCounterpartyId}
            or jsonb_exists(
              coalesce(${members.externalRefs}->'msAliasCounterpartyIds', '[]'::jsonb),
              ${msCounterpartyId}
            )
            or (${phoneDigits} <> '' and ${members.phone} = ${phoneDigits})
          )`,
        ),
      )
      .limit(1);
    if (!row) return undefined;
    return { id: row.id, needsLink: !row.linked };
  }
}

/** Extracts the trailing UUID from a MoySklad meta.href. */
function uuidFromHref(href: string | undefined): string | null {
  if (!href) return null;
  const match =
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(href);
  return match ? match[0] : null;
}

function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
