import { Body, Controller, HttpCode, HttpStatus, Post } from "@nestjs/common";
import { IsInt, IsOptional, IsUUID, Min } from "class-validator";
import { AuditService } from "../../audit/audit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../../auth/decorators/current-employee.decorator.js";
import { Roles } from "../../auth/decorators/roles.decorator.js";
import { TeycaSyncService } from "./teyca-sync.service.js";

export class TeycaSyncRunDto {
  /** Ограничить прогон для проверки (например, 200 карт). */
  @IsOptional()
  @IsInt()
  @Min(1)
  maxPasses?: number;

  @IsOptional()
  @IsUUID()
  tenantId?: string;
}

/**
 * Ручной запуск синхронизации Тейки → Лоя (ADR 0013): полный проход или
 * ограниченный (maxPasses) для проверки. Тот же мьютекс, что и у расписания.
 */
@Controller("teyca/sync")
@Roles("super_admin", "tenant_admin")
export class TeycaSyncAdminController {
  constructor(
    private readonly sync: TeycaSyncService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async run(
    @Body() dto: TeycaSyncRunDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const report = await this.sync.syncAll({ maxPasses: dto.maxPasses });
    this.audit.record({
      actor,
      tenantId: actor.tenantId ?? null,
      action: "teyca.sync_run",
      entityType: "tenant",
      entityId: dto.tenantId ?? actor.tenantId ?? "prohook",
      details: { ...report, errorSamples: report.errorSamples.length },
    });
    return report;
  }
}
