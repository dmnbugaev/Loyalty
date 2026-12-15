import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { IsBoolean, IsOptional, IsUUID } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { resolveCreationTenant, listTenantFilter } from "../common/tenant-scope.js";
import { TenantsService } from "../tenants/tenants.service.js";
import { ImportService } from "./import.service.js";
import { parseTeycaXlsx } from "./teyca.parser.js";
import { MoySkladClient } from "./moysklad.client.js";

export class MoySkladImportDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

@Controller("imports")
@Roles(...FULL_ACCESS_ROLES)
export class ImportsController {
  constructor(
    private readonly imports: ImportService,
    private readonly tenants: TenantsService,
    private readonly moysklad: MoySkladClient,
    private readonly audit: AuditService,
  ) {}

  /** Teyca Excel upload. dryRun=true (default) only produces a report. */
  @Post("teyca")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 20 * 1024 * 1024 } }))
  async uploadTeyca(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query("tenantId") tenantId: string | undefined,
    @Query("dryRun") dryRun: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    if (!file?.buffer) {
      throw new NotFoundException("Файл не получен — поле file обязательно");
    }
    const targetTenant = resolveCreationTenant(actor, tenantId);
    await this.tenants.findById(targetTenant);
    const rows = await parseTeycaXlsx(file.buffer);
    const report = await this.imports.run({
      tenantId: targetTenant,
      source: "teyca",
      fileName: file.originalname,
      rows,
      dryRun: dryRun !== "false",
      createdBy: actor.id,
    });
    this.audit.record({
      actor,
      tenantId: targetTenant,
      action: "import.teyca",
      entityType: "import_batch",
      entityId: report.batchId,
      details: { dryRun: report.dryRun, ...report.stats },
    });
    return report;
  }

  /** Pulls Bunker counterparties with bonusPoints from MoySklad. */
  @Post("moysklad")
  @HttpCode(HttpStatus.OK)
  async importMoySklad(
    @Body() dto: MoySkladImportDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const targetTenant = resolveCreationTenant(actor, dto.tenantId);
    const tenant = await this.tenants.findById(targetTenant);
    const rows = [];
    for await (const row of this.moysklad.counterparties(tenant.slug)) {
      rows.push({ ...row, externalRefs: { msCounterpartyId: row.msCounterpartyId } });
    }
    const report = await this.imports.run({
      tenantId: targetTenant,
      source: "moysklad",
      rows,
      dryRun: dto.dryRun !== false,
      createdBy: actor.id,
    });
    this.audit.record({
      actor,
      tenantId: targetTenant,
      action: "import.moysklad",
      entityType: "import_batch",
      entityId: report.batchId,
      details: { dryRun: report.dryRun, ...report.stats },
    });
    return report;
  }

  @Get()
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
  ) {
    return this.imports.listBatches(listTenantFilter(actor, tenantId));
  }

  @Get(":id")
  async getById(
    @Param("id", ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("page", ParseIntPipe) page = 1,
    @Query("limit", ParseIntPipe) limit = 50,
  ) {
    const result = await this.imports.batchWithRecords(id, Math.max(1, page), Math.min(200, Math.max(1, limit)));
    if (!result) throw new NotFoundException("Batch not found");
    if (actor.role !== "super_admin" && result.batch.tenantId !== actor.tenantId) {
      throw new NotFoundException("Batch not found");
    }
    return result;
  }

  @Get(":id/reconciliation")
  async reconciliation(
    @Param("id", ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const result = await this.imports.batchWithRecords(id, 1, 1);
    if (!result) throw new NotFoundException("Batch not found");
    if (actor.role !== "super_admin" && result.batch.tenantId !== actor.tenantId) {
      throw new NotFoundException("Batch not found");
    }
    return this.imports.reconciliationForBatch(id);
  }
}
