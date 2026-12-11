import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import {
  IsIn,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { AuditService } from '../audit/audit.service.js';
import { resolveCreationTenant } from '../common/tenant-scope.js';
import { RFM_SEGMENTS, RfmService, type RfmThresholds } from './rfm.service.js';

class RfmThresholdsDto implements RfmThresholds {
  @IsInt()
  @Min(0)
  recencyLow!: number;

  @IsInt()
  @Min(0)
  recencyHigh!: number;

  @IsInt()
  @Min(0)
  frequencyLow!: number;

  @IsInt()
  @Min(0)
  frequencyHigh!: number;

  @IsInt()
  @Min(0)
  monetaryLow!: number;

  @IsInt()
  @Min(0)
  monetaryHigh!: number;
}

export class SaveRfmSettingsDto {
  @IsInt()
  @Min(30)
  @Max(1095)
  days!: number;

  @IsIn(['auto', 'manual'])
  mode!: 'auto' | 'manual';

  @IsOptional()
  @ValidateNested()
  @Type(() => RfmThresholdsDto)
  thresholds?: RfmThresholdsDto;
}

const SEGMENT_KEYS = new Set(RFM_SEGMENTS.map((s) => s.key));

/** RFM-анализ (Teyca parity): report, per-segment members, saved settings. */
@Controller('admin/rfm')
export class RfmController {
  constructor(
    private readonly rfm: RfmService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @Roles('super_admin', 'tenant_admin', 'manager')
  async report(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId: string | undefined,
    @Query('days', new DefaultValuePipe(0), ParseIntPipe) days: number,
    @Query('mode') mode: string | undefined,
  ) {
    const tenant = resolveCreationTenant(actor, tenantId);
    const override: Record<string, unknown> = {};
    if (days >= 30) override.days = days;
    if (mode === 'auto' || mode === 'manual') override.mode = mode;
    return this.rfm.analyze(tenant, override);
  }

  @Get('members')
  @Roles('super_admin', 'tenant_admin', 'manager')
  async members(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId: string | undefined,
    @Query('segment') segment: string | undefined,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(25), ParseIntPipe) limit = 25,
  ) {
    if (!segment || !SEGMENT_KEYS.has(segment)) {
      throw new BadRequestException('Unknown segment');
    }
    const tenant = resolveCreationTenant(actor, tenantId);
    return this.rfm.members(
      tenant,
      segment,
      Math.max(1, page),
      Math.min(100, Math.max(1, limit)),
    );
  }

  @Get('settings')
  @Roles('super_admin', 'tenant_admin', 'manager')
  async settings(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId: string | undefined,
  ) {
    return this.rfm.loadSettings(resolveCreationTenant(actor, tenantId));
  }

  @Post('settings')
  @Roles('super_admin', 'tenant_admin')
  async saveSettings(
    @Body() dto: SaveRfmSettingsDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId: string | undefined,
  ) {
    const tenant = resolveCreationTenant(actor, tenantId);
    const saved = await this.rfm.saveSettings(tenant, dto);
    this.audit.record({
      actor,
      tenantId: tenant,
      action: 'rfm.settings_saved',
      entityType: 'tenant',
      entityId: tenant,
      details: {
        days: dto.days,
        mode: dto.mode,
        thresholds: dto.thresholds ?? null,
      },
    });
    return saved;
  }
}
