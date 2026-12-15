import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { AuditService } from "../audit/audit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { assertTenantAccess } from "../common/tenant-scope.js";
import {
  CreateLoyaltyRuleDto,
  UpdateLoyaltyRuleDto,
  UpdateLoyaltyRuleStatusDto,
} from "./dto/loyalty-rules.dto.js";
import { LoyaltyRulesService } from "./loyalty-rules.service.js";

@Controller("loyalty-rules")
export class LoyaltyRulesController {
  constructor(
    private readonly rules: LoyaltyRulesService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles(...FULL_ACCESS_ROLES)
  async create(
    @Body() dto: CreateLoyaltyRuleDto,
    @Query("tenantId") tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const targetTenant =
      actor.role === "super_admin" ? tenantId : (actor.tenantId as string);
    if (!targetTenant) throw new NotFoundException("tenantId is required");
    const rule = await this.rules.create(dto, targetTenant, actor.id);
    this.audit.record({
      actor,
      tenantId: targetTenant,
      action: "loyalty_rule.created",
      entityType: "loyalty_rule",
      entityId: rule.id,
      details: { name: rule.name, ruleType: rule.ruleType, parameters: rule.parameters },
    });
    return rule;
  }

  @Get()
  @Roles(...FULL_ACCESS_ROLES)
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
    @Query("status") status?: string,
  ) {
    const targetTenant = actor.role === "super_admin" ? tenantId ?? null : actor.tenantId;
    if (!targetTenant) return [];
    return this.rules.list(targetTenant, status);
  }

  @Patch(":id")
  @Roles(...FULL_ACCESS_ROLES)
  async update(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateLoyaltyRuleDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const rule = await this.rules.findById(id);
    assertTenantAccess(actor, rule.tenantId);
    const updated = await this.rules.update(id, dto);
    this.audit.record({
      actor,
      tenantId: rule.tenantId,
      action: "loyalty_rule.updated",
      entityType: "loyalty_rule",
      entityId: id,
      details: { fields: Object.keys(dto), version: updated.version },
    });
    return updated;
  }

  @Patch(":id/status")
  @Roles(...FULL_ACCESS_ROLES)
  async setStatus(
    @Param("id", ParseUUIDPipe) id: string,
    @Body() dto: UpdateLoyaltyRuleStatusDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const rule = await this.rules.findById(id);
    assertTenantAccess(actor, rule.tenantId);
    const updated = await this.rules.setStatus(id, dto.status);
    this.audit.record({
      actor,
      tenantId: rule.tenantId,
      action: "loyalty_rule.status_changed",
      entityType: "loyalty_rule",
      entityId: id,
      details: { status: dto.status },
    });
    return updated;
  }
}
