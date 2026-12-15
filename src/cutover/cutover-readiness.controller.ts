import { Controller, ForbiddenException, Get, Query } from "@nestjs/common";
import { IsOptional, IsUUID } from "class-validator";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { CutoverReadinessService, type ReadinessReport } from "./cutover-readiness.service.js";

export class ReadinessQueryDto {
  /** Сеть для проверки; по умолчанию — своя, у super_admin — все активные. */
  @IsOptional()
  @IsUUID()
  tenantId?: string;
}

/**
 * Отчёт готовности к переключению сети на «Лою» (cutover, ADR 0013): одна
 * ручка вместо ручных SQL-проверок перед днём X. Читает БД и МойСклад,
 * ничего не меняет.
 */
@Controller("cutover/readiness")
@Roles(...FULL_ACCESS_ROLES)
export class CutoverReadinessController {
  constructor(private readonly readiness: CutoverReadinessService) {}

  @Get()
  async get(
    @Query() dto: ReadinessQueryDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ): Promise<ReadinessReport> {
    if (actor.role !== "super_admin" && dto.tenantId && dto.tenantId !== actor.tenantId) {
      throw new ForbiddenException("Чужая сеть недоступна");
    }
    return this.readiness.buildFor({
      requestedTenantId: dto.tenantId,
      actorTenantId: actor.tenantId,
    });
  }
}
