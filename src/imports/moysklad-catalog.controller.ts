import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import { IsBoolean, IsOptional, IsUUID } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { resolveCreationTenant } from "../common/tenant-scope.js";
import { TenantsService } from "../tenants/tenants.service.js";
import { MoyskladCatalogService } from "./moysklad-catalog.service.js";

export class CatalogSyncDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /** Report only, write nothing (the default, as with the importers). */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

@Controller("moysklad/products")
export class MoyskladCatalogController {
  constructor(
    private readonly catalog: MoyskladCatalogService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  /** Pulls the product catalog from MoySklad into the local snapshot. */
  @Post("sync")
  @Roles("super_admin", "tenant_admin")
  async sync(
    @Body() dto: CatalogSyncDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(tenantId);
    const report = await this.catalog.syncTenant(tenant.slug, tenant.id, dto.dryRun ?? true);
    this.audit.record({
      tenantId,
      actor,
      action: "moysklad.products_sync",
      entityType: "tenant",
      entityId: tenantId,
      details: report,
    });
    return report;
  }

  /** Catalog for the redemption basket picker in the cashier panel. */
  @Get()
  @Roles("super_admin", "tenant_admin", "manager", "cashier")
  async list(
    @Query("search") search: string | undefined,
    @Query("tenantId") tenantId: string | undefined,
    @Query("group") group: string | undefined,
    @Query("limit") limit: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const scope =
      actor.role === "super_admin"
        ? resolveCreationTenant(actor, tenantId)
        : (actor.tenantId as string);
    return this.catalog.listForTenant(
      scope,
      search?.trim() || undefined,
      Number(limit) || 50,
      group?.trim() || undefined,
    );
  }

  /** Distinct product groups — the РМК "Группы" side panel. */
  @Get("groups")
  @Roles("super_admin", "tenant_admin", "manager", "cashier")
  async groups(
    @Query("tenantId") tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const scope =
      actor.role === "super_admin"
        ? resolveCreationTenant(actor, tenantId)
        : (actor.tenantId as string);
    return { groups: await this.catalog.groupsForTenant(scope) };
  }
}
