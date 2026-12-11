import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { definedEntries, definedKeys } from '../audit/audit-details.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import {
  listTenantFilter,
  resolveCreationTenant,
} from '../common/tenant-scope.js';
import { TenantsService } from '../tenants/tenants.service.js';
import {
  CreatePromotionDto,
  SetPromotionStatusDto,
  UpdatePromotionDto,
} from './dto/promotion.dto.js';
import { PromotionsService } from './promotions.service.js';

@Controller('promotions')
export class PromotionsController {
  constructor(
    private readonly promotionsService: PromotionsService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('super_admin', 'tenant_admin')
  async create(
    @Body() dto: CreatePromotionDto,
    @Query('tenantId') tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const targetTenant = resolveCreationTenant(actor, tenantId);
    await this.tenants.findById(targetTenant);
    const promotion = await this.promotionsService.create(
      dto,
      targetTenant,
      actor.id,
    );
    this.audit.record({
      actor,
      tenantId: targetTenant,
      action: 'promotion.created',
      entityType: 'promotion',
      entityId: promotion.id,
      details: {
        title: promotion.title,
        status: promotion.status,
        startsAt: promotion.startsAt,
        endsAt: promotion.endsAt,
        priority: promotion.priority,
        ruleTypes: promotion.rules.map((rule) => rule.ruleType),
      },
    });
    return promotion;
  }

  @Get('slots')
  @Roles('super_admin', 'tenant_admin', 'manager')
  async slots(): Promise<ReturnType<PromotionsService['slotsReport']>> {
    return this.promotionsService.slotsReport();
  }

  @Get()
  @Roles('super_admin', 'tenant_admin', 'manager')
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
    @Query('status') status?: string,
  ) {
    return this.promotionsService.list(
      listTenantFilter(actor, tenantId),
      status,
    );
  }

  @Get(':id')
  @Roles('super_admin', 'tenant_admin', 'manager')
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    return promotion;
  }

  @Patch(':id')
  @Roles('super_admin', 'tenant_admin')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePromotionDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    const updated = await this.promotionsService.update(id, dto);
    this.audit.record({
      actor,
      tenantId: promotion.tenantId,
      action: 'promotion.updated',
      entityType: 'promotion',
      entityId: id,
      details: {
        fields: definedKeys(dto),
        changes: definedEntries(dto),
        version: updated.version,
      },
    });
    return updated;
  }

  @Patch(':id/status')
  @HttpCode(HttpStatus.OK)
  @Roles('super_admin', 'tenant_admin')
  async setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPromotionStatusDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    const updated = await this.promotionsService.setStatus(id, dto.status);
    this.audit.record({
      actor,
      tenantId: promotion.tenantId,
      action: 'promotion.status_changed',
      entityType: 'promotion',
      entityId: id,
      details: { from: promotion.status, to: dto.status },
    });
    return updated;
  }

  @Post(':id/clone')
  @Roles('super_admin', 'tenant_admin')
  async clone(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const source = await this.promotionsService.findById(id);
    this.assertAccess(actor, source.tenantId);
    const cloned = await this.promotionsService.clone(id);
    this.audit.record({
      actor,
      tenantId: source.tenantId,
      action: 'promotion.cloned',
      entityType: 'promotion',
      entityId: cloned.id,
      details: { sourceId: id, sourceTitle: source.title, title: cloned.title },
    });
    return cloned;
  }

  private assertAccess(actor: AuthenticatedEmployee, tenantId: string): void {
    if (actor.role !== 'super_admin' && actor.tenantId !== tenantId) {
      throw new NotFoundException('Promotion not found');
    }
  }
}
