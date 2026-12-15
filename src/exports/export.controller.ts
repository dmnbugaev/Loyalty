import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Res,
  StreamableFile,
} from "@nestjs/common";
import type { Response } from "express";
import { IsDateString, IsOptional, IsUUID } from "class-validator";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { resolveCreationTenant } from "../common/tenant-scope.js";
import { ExportService } from "./export.service.js";

export class ExportOperationsDto {
  /** Super admin picks the network; other roles are scoped implicitly. */
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /** One member's operations (the client card «Экспорт» button). */
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsDateString()
  from?: string;

  @IsOptional()
  @IsDateString()
  to?: string;
}

function parseDate(value: string | undefined, label: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${label} must be a valid ISO date`);
  }
  return date;
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

@Controller("admin/export")
export class ExportController {
  constructor(private readonly exports: ExportService) {}

  /** Client base as XLSX — the «Экспорт данных» role of the Teyca cabinet. */
  @Get("members")
  @Roles(...FULL_ACCESS_ROLES)
  async members(
    @Query("tenantId") tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const scope = resolveScope(actor, tenantId);
    const buffer = await this.exports.membersWorkbook(scope);
    res.set({
      "Content-Type": XLSX_TYPE,
      "Content-Disposition": `attachment; filename="loya-members-${fileStamp()}.xlsx"`,
    });
    return new StreamableFile(buffer);
  }

  /** Operations ledger as XLSX, optionally scoped to one member and period. */
  @Get("operations")
  @Roles(...FULL_ACCESS_ROLES)
  async operations(
    @Query() dto: ExportOperationsDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const scope = resolveScope(actor, dto.tenantId);
    const buffer = await this.exports.operationsWorkbook({
      tenantId: scope,
      memberId: dto.memberId,
      from: parseDate(dto.from, "from"),
      to: parseDate(dto.to, "to"),
    });
    res.set({
      "Content-Type": XLSX_TYPE,
      "Content-Disposition": `attachment; filename="loya-operations-${fileStamp()}.xlsx"`,
    });
    return new StreamableFile(buffer);
  }
}

function resolveScope(actor: AuthenticatedEmployee, tenantId: string | undefined): string {
  return actor.role === "super_admin" ? resolveCreationTenant(actor, tenantId) : (actor.tenantId as string);
}

function fileStamp(): string {
  return new Date().toISOString().slice(0, 10);
}
