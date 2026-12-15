import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { definedKeys } from '../audit/audit-details.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { FULL_ACCESS_ROLES } from '../auth/roles.js';
import { assertTenantAccess } from '../common/tenant-scope.js';
import { CreateTenantDto, UpdateTenantDto } from './dto/tenant.dto.js';
import { TenantsService } from './tenants.service.js';

@Controller('tenants')
export class TenantsController {
  constructor(
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('super_admin')
  async create(
    @Body() dto: CreateTenantDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenant = await this.tenants.create(dto);
    this.audit.record({
      actor,
      action: 'tenant.created',
      entityType: 'tenant',
      entityId: tenant.id,
      details: { slug: tenant.slug, name: tenant.name },
    });
    return tenant;
  }

  @Get()
  @Roles(...FULL_ACCESS_ROLES)
  async list(@CurrentEmployee() actor: AuthenticatedEmployee) {
    const rows = await this.tenants.list();
    // Tenant employees see only their own network.
    return rows
      .filter(
        (row) => actor.role === 'super_admin' || row.id === actor.tenantId,
      )
      .map((row) => ({ ...row, settings: row.settings }));
  }

  @Get(':id')
  @Roles(...FULL_ACCESS_ROLES)
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const row = await this.tenants.findById(id);
    assertTenantAccess(actor, row.id);
    return row;
  }

  @Patch(':id')
  @Roles(...FULL_ACCESS_ROLES)
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateTenantDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    await this.tenants.findById(id);
    assertTenantAccess(actor, id);
    if (actor.role !== 'super_admin' && dto.status !== undefined) {
      throw new NotFoundException('Resource not found');
    }
    const tenant = await this.tenants.update(id, dto);
    this.audit.record({
      actor,
      tenantId: tenant.id,
      action: 'tenant.updated',
      entityType: 'tenant',
      entityId: tenant.id,
      details: {
        fields: definedKeys(dto),
        // Scalar values are logged verbatim; for settings only the keys are
        // recorded so future sensitive settings never land in the log.
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(dto.settings !== undefined
          ? { settingsKeys: Object.keys(dto.settings) }
          : {}),
      },
    });
    return tenant;
  }
}
