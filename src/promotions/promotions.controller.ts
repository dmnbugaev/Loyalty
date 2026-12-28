import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Ip,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { OFFICE_ROLES } from '../auth/roles.js';
import {
  listTenantFilter,
  resolveCreationTenant,
} from '../common/tenant-scope.js';
import { TenantsService } from '../tenants/tenants.service.js';
import {
  CreatePromotionDto,
  PromotionListQueryDto,
  SetPromotionStatusDto,
  UpdatePromotionDto,
} from './dto/promotion.dto.js';
import { PromotionsService } from './promotions.service.js';

@Controller('promotions')
export class PromotionsController {
  constructor(
    private readonly promotionsService: PromotionsService,
    private readonly tenants: TenantsService,
  ) {}

  @Post()
  @Roles(...OFFICE_ROLES)
  async create(
    @Body() dto: CreatePromotionDto,
    @Query('tenantId') tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const targetTenant = resolveCreationTenant(actor, tenantId);
    await this.tenants.findById(targetTenant);
    return this.promotionsService.create(dto, targetTenant, actor.id, {
      actor,
      ip,
    });
  }

  @Get('slots')
  @Roles(...OFFICE_ROLES)
  async slots(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
  ): Promise<ReturnType<PromotionsService['slotsReport']>> {
    return this.promotionsService.slotsReport(listTenantFilter(actor, tenantId));
  }

  @Get()
  @Roles(...OFFICE_ROLES)
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query() query: PromotionListQueryDto,
  ) {
    return this.promotionsService.list(
      listTenantFilter(actor, query.tenantId),
      query.status,
      query.query,
    );
  }

  @Get(':id')
  @Roles(...OFFICE_ROLES)
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    return promotion;
  }

  @Patch(':id')
  @Roles(...OFFICE_ROLES)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePromotionDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    return this.promotionsService.update(id, dto, { actor, ip });
  }

  @Patch(':id/status')
  @HttpCode(HttpStatus.OK)
  @Roles(...OFFICE_ROLES)
  async setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPromotionStatusDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const promotion = await this.promotionsService.findById(id);
    this.assertAccess(actor, promotion.tenantId);
    return this.promotionsService.setStatus(id, dto.status, { actor, ip });
  }

  @Post(':id/clone')
  @Roles(...OFFICE_ROLES)
  async clone(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const source = await this.promotionsService.findById(id);
    this.assertAccess(actor, source.tenantId);
    return this.promotionsService.clone(id, { actor, ip });
  }

  private assertAccess(actor: AuthenticatedEmployee, tenantId: string): void {
    if (actor.role !== 'super_admin' && actor.tenantId !== tenantId) {
      throw new NotFoundException('Promotion not found');
    }
  }
}
