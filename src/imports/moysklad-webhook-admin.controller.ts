import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Ip,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { FULL_ACCESS_ROLES } from '../auth/roles.js';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { DB, type Db } from '../database/database.module.js';
import { outboxEvents } from '../database/schema.js';
import { OutboxService } from '../outbox/outbox.service.js';
import {
  assertTenantAccess,
  listTenantFilter,
  resolveCreationTenant,
} from '../common/tenant-scope.js';
import { MOYSKLAD_DISCOUNT_APPLY_EVENT } from './moysklad-discount.service.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { MoyskladCounterpartySyncService } from './moysklad-counterparty-sync.service.js';
import { MoyskladBalancePushService } from './moysklad-balance-push.service.js';
import { MoySkladClient } from './moysklad.client.js';
import { MoyskladPollerService } from './moysklad-poller.service.js';
import { MoyskladStoreSyncService } from './moysklad-store-sync.service.js';

export class RegisterWebhooksDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /**
   * Public base URL of Loya (https://loyalty.example). Defaults to
   * MOYSKLAD_WEBHOOK_URL_BASE from env.
   */
  @IsOptional()
  @IsString()
  @Length(8, 200)
  baseUrl?: string;
}

/**
 * Admin management of the outgoing MoySklad webhook subscriptions
 * (ADR 0008): register once the public URL exists, list, remove.
 */
@Controller('moysklad/webhooks')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladWebhookAdminController {
  constructor(
    private readonly moysklad: MoySkladClient,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  async register(
    @Body() dto: RegisterWebhooksDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    const perTenant = `MOYSKLAD_WEBHOOK_URL_BASE_${tenant.slug.toUpperCase().replace(/-/g, '_')}`;
    const baseUrl =
      dto.baseUrl?.trim() ||
      process.env[perTenant] ||
      process.env.MOYSKLAD_WEBHOOK_URL_BASE;
    if (!baseUrl || !baseUrl.startsWith('https://')) {
      throw new NotFoundException(
        'baseUrl обязателен (https) — передайте явно или задайте MOYSKLAD_WEBHOOK_URL_BASE',
      );
    }
    const result = await this.moysklad.registerWebhooks(tenant.slug, baseUrl);
    this.audit.record({
      tenantId,
      actor,
      action: 'moysklad.webhooks_register',
      entityType: 'tenant',
      entityId: tenantId,
      details: {
        registered: result.registered,
        skipped: result.skipped,
        baseUrl,
      },
    });
    return result;
  }

  @Get()
  async list(
    @Query('tenantId') tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const scope =
      actor.role === 'super_admin'
        ? resolveCreationTenant(actor, tenantId)
        : (actor.tenantId as string);
    const tenant = await this.tenants.findById(scope);
    return { items: await this.moysklad.webhooksList(tenant.slug) };
  }

  @Delete(':id')
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RegisterWebhooksDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    await this.moysklad.deleteWebhook(tenant.slug, id);
    this.audit.record({
      tenantId,
      actor,
      action: 'moysklad.webhooks_delete',
      entityType: 'moysklad_webhook',
      entityId: id,
    });
    return { removed: id };
  }
}

/**
 * Manual run of the MoySklad intake poller (the webhook-free mechanism,
 * owner decision 29.11.2026). Super admins run all active networks; tenant
 * employees run only their own network. Idempotency anchors match webhooks.
 */
@Controller('moysklad/poll')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladPollAdminController {
  constructor(
    private readonly poller: MoyskladPollerService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  async run(@CurrentEmployee() actor: AuthenticatedEmployee) {
    const report = await this.poller.pollOnce(
      actor.role === 'super_admin' ? undefined : (actor.tenantId as string),
    );
    this.audit.record({
      actor,
      tenantId: actor.tenantId ?? null,
      action: 'moysklad.poll_run',
      entityType: 'tenant',
      // Global run (super admin) has no tenant uuid — the scope lives in
      // details; a non-uuid entityId would silently lose the row on insert.
      entityId: actor.tenantId ?? null,
      details: {
        scope: actor.tenantId ?? 'all',
        tenants: report.tenants.map((t) => ({
          slug: t.slug,
          counterparties: t.counterparties,
          sales: t.sales,
        })),
      },
    });
    return report;
  }
}

export class LinkCounterpartiesDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /** Default true: the report only shows what would happen. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** Counterparty creations per run; re-run to continue a big base. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  limit?: number;
}

/**
 * Backfill (ADR 0014): links members without msCounterpartyId to MoySklad
 * counterparties — by phone with the ones that exist, creating the rest.
 * The prerequisite for poller accruals over an existing base (ProHook's
 * Teyca cutover, ADR 0013 step 3).
 */
@Controller('moysklad/counterparties')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladCounterpartyAdminController {
  constructor(
    private readonly sync: MoyskladCounterpartySyncService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post('link')
  async link(
    @Body() dto: LinkCounterpartiesDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    const report = await this.sync.backfillLink(tenant, {
      dryRun: dto.dryRun,
      limit: dto.limit,
    });
    this.audit.record({
      tenantId,
      actor,
      action: 'moysklad.counterparty_link',
      entityType: 'tenant',
      entityId: tenantId,
      details: {
        dryRun: report.dryRun,
        membersWithoutLink: report.membersWithoutLink,
        linked: report.linked,
        created: report.created,
        duplicatePhones: report.duplicatePhones,
        dedupPrimary: report.dedupPrimary,
        dedupAliases: report.dedupAliases,
        createLimitReached: report.createLimitReached,
        errors: report.errors,
      },
    });
    return report;
  }
}

export class SyncStoresDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /** Default true: the report only shows what would happen. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

/**
 * Store mapping (ADR 0014): mirrors the account's MoySklad warehouses into
 * Loya stores by external_id, so sale documents from any warehouse resolve
 * to a store and accrue instead of being skipped ("store not mapped").
 */
@Controller('moysklad/stores')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladStoreSyncAdminController {
  constructor(
    private readonly sync: MoyskladStoreSyncService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post('sync')
  async run(
    @Body() dto: SyncStoresDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    const report = await this.sync.syncStores(tenant, { dryRun: dto.dryRun });
    this.audit.record({
      tenantId,
      actor,
      action: 'moysklad.store_sync',
      entityType: 'tenant',
      entityId: tenantId,
      details: {
        dryRun: report.dryRun,
        total: report.total,
        matched: report.matched,
        created: report.created,
        skippedArchived: report.skippedArchived,
      },
    });
    return report;
  }
}

class DiscountDeliveriesQueryDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @IsOptional()
  @IsIn(['pending', 'processing', 'failed'])
  status?: 'pending' | 'processing' | 'failed';
}

@Controller('moysklad/discount-deliveries')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladDiscountDeliveryAdminController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query() query: DiscountDeliveriesQueryDto,
  ) {
    const tenant = listTenantFilter(actor, query.tenantId);
    const conditions = [
      eq(outboxEvents.eventType, MOYSKLAD_DISCOUNT_APPLY_EVENT),
      ...(query.status
        ? [eq(outboxEvents.status, query.status)]
        : [inArray(outboxEvents.status, ['pending', 'processing', 'failed'])]),
      ...(tenant ? [sqlTenant(tenant)] : []),
    ];
    const items = await this.db
      .select({
        id: outboxEvents.id,
        payload: outboxEvents.payload,
        status: outboxEvents.status,
        attempts: outboxEvents.attempts,
        nextAttemptAt: outboxEvents.nextAttemptAt,
        lastError: outboxEvents.lastError,
        sentAt: outboxEvents.sentAt,
        createdAt: outboxEvents.createdAt,
      })
      .from(outboxEvents)
      .where(and(...conditions))
      .orderBy(desc(outboxEvents.createdAt))
      .limit(100);
    return { items };
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  async retry(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const [event] = await this.db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.id, id),
          eq(outboxEvents.eventType, MOYSKLAD_DISCOUNT_APPLY_EVENT),
        ),
      )
      .limit(1);
    if (!event) throw new NotFoundException('Discount delivery not found');
    const payload = event.payload as {
      tenantId?: string;
      entity?: string;
      docId?: string;
      promotionIds?: string[];
    };
    if (!payload.tenantId)
      throw new NotFoundException('Discount delivery tenant is missing');
    assertTenantAccess(actor, payload.tenantId);
    if (event.status === 'processing') {
      throw new ConflictException('Discount delivery is already running');
    }
    const previousStatus = event.status;
    await this.db
      .update(outboxEvents)
      .set({
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
        lastError: null,
        sentAt: null,
      })
      .where(eq(outboxEvents.id, id));
    const promotionIds = payload.promotionIds ?? [];
    if (promotionIds.length === 0) {
      await this.audit.recordAsync({
        actor,
        tenantId: payload.tenantId,
        action: 'moysklad.discount_retry_requested',
        entityType: 'moysklad_sale',
        entityId: payload.docId ?? null,
        details: { outboxId: id, entity: payload.entity, previousStatus },
        ip,
      });
    } else {
      for (const promotionId of promotionIds) {
        await this.audit.recordAsync({
          actor,
          tenantId: payload.tenantId,
          action: 'promotion.discount_retry_requested',
          entityType: 'promotion',
          entityId: promotionId,
          details: {
            outboxId: id,
            entity: payload.entity,
            documentId: payload.docId,
            previousStatus,
          },
          ip,
        });
      }
    }
    void this.outbox.kick();
    return { id, status: 'pending' };
  }
}

function sqlTenant(tenantId: string) {
  return sql`${outboxEvents.payload}->>'tenantId' = ${tenantId}`;
}

/**
 * Manual run and status of the MoySklad balance push (ADR 0026): Loya writes
 * member balances to counterparty.bonusPoints so the МойСклад касса displays
 * them. Super admins run all allowlisted networks; tenant employees run only
 * their own. Serves MOYSKLAD_BALANCE_PUSH_TENANTS — a tenant outside the
 * allowlist reports an empty run.
 */
@Controller('moysklad/balances/push')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladBalancePushAdminController {
  constructor(
    private readonly balancePush: MoyskladBalancePushService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async run(@CurrentEmployee() actor: AuthenticatedEmployee) {
    const report = await this.balancePush.pushOnce(
      actor.role === 'super_admin' ? undefined : (actor.tenantId as string),
    );
    this.audit.record({
      actor,
      tenantId: actor.tenantId ?? null,
      action: 'moysklad.balance_push',
      entityType: 'tenant',
      entityId: actor.tenantId ?? null,
      details: {
        scope: actor.tenantId ?? 'all',
        tenants: report.tenants.map((t) => ({
          slug: t.slug,
          mode: t.mode,
          pushed: t.pushed,
          initialDone: t.initialDone,
          skippedReason: t.skippedReason,
        })),
      },
    });
    return report;
  }

  @Get()
  status() {
    return this.balancePush.status();
  }
}
