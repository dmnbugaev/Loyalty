import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { IsOptional, IsString, IsUUID, Length } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { resolveCreationTenant } from "../common/tenant-scope.js";
import { TenantsService } from "../tenants/tenants.service.js";
import { MoySkladClient } from "./moysklad.client.js";
import { MoyskladPollerService } from "./moysklad-poller.service.js";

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
@Controller("moysklad/webhooks")
@Roles("super_admin", "tenant_admin")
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
    const perTenant = `MOYSKLAD_WEBHOOK_URL_BASE_${tenant.slug.toUpperCase().replace(/-/g, "_")}`;
    const baseUrl =
      dto.baseUrl?.trim() || process.env[perTenant] || process.env.MOYSKLAD_WEBHOOK_URL_BASE;
    if (!baseUrl || !baseUrl.startsWith("https://")) {
      throw new NotFoundException(
        "baseUrl обязателен (https) — передайте явно или задайте MOYSKLAD_WEBHOOK_URL_BASE",
      );
    }
    const result = await this.moysklad.registerWebhooks(tenant.slug, baseUrl);
    this.audit.record({
      tenantId,
      actor,
      action: "moysklad.webhooks_register",
      entityType: "tenant",
      entityId: tenantId,
      details: { registered: result.registered, skipped: result.skipped, baseUrl },
    });
    return result;
  }

  @Get()
  async list(
    @Query("tenantId") tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const scope =
      actor.role === "super_admin"
        ? resolveCreationTenant(actor, tenantId)
        : (actor.tenantId as string);
    const tenant = await this.tenants.findById(scope);
    return { items: await this.moysklad.webhooksList(tenant.slug) };
  }

  @Delete(":id")
  async remove(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: RegisterWebhooksDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    await this.moysklad.deleteWebhook(tenant.slug, id);
    this.audit.record({
      tenantId,
      actor,
      action: "moysklad.webhooks_delete",
      entityType: "moysklad_webhook",
      entityId: id,
    });
    return { removed: id };
  }
}

/**
 * Manual run of the MoySklad intake poller (the webhook-free mechanism,
 * owner decision 29.11.2026). Runs over all active networks; safe to call
 * anytime — accrual idempotency anchors are the same as the webhook path.
 */
@Controller("moysklad/poll")
@Roles("super_admin", "tenant_admin")
export class MoyskladPollAdminController {
  constructor(
    private readonly poller: MoyskladPollerService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  async run(@CurrentEmployee() actor: AuthenticatedEmployee) {
    const report = await this.poller.pollOnce();
    this.audit.record({
      actor,
      tenantId: actor.tenantId ?? null,
      action: "moysklad.poll_run",
      entityType: "tenant",
      entityId: actor.tenantId ?? "all",
      details: {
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
