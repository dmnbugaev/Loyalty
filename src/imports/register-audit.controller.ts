import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service.js";
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { RegisterAuditService } from "./register-audit.service.js";

/**
 * Cash-register audit for the admin panel: the latest stored nightly runs
 * (per tenant, from system_checks) and a manual "run now" trigger used to
 * verify the numbers right after deploy or when a store calls in.
 */
@Controller("admin/register-audit")
@Roles(...FULL_ACCESS_ROLES)
export class RegisterAuditAdminController {
  constructor(
    private readonly registerAudit: RegisterAuditService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async recent(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("limit") limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw) || 14, 1), 90);
    const rows = await this.registerAudit.recentChecks(limit);
    // Multi-tenant isolation: super admins see both networks, everyone
    // else only their own tenant's checks.
    return actor.role === "super_admin"
      ? rows
      : rows.filter((row) => row.tenantId === actor.tenantId);
  }

  @Post("run")
  @HttpCode(HttpStatus.OK)
  async run(@CurrentEmployee() actor: AuthenticatedEmployee) {
    const report =
      actor.role === "super_admin" || !actor.tenantId
        ? await this.registerAudit.runForAllTenants()
        : await this.registerAudit.runForActorTenant(actor.tenantId);
    this.audit.record({
      actor,
      tenantId: actor.tenantId ?? null,
      action: "register_audit.run",
      entityType: "tenant",
      entityId: actor.tenantId ?? null,
      details: { scope: actor.tenantId ?? "all" },
    });
    return report;
  }
}
