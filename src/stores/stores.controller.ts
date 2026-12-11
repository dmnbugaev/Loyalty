import {
  Body,
  Controller,
  Get,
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
  assertTenantAccess,
  listTenantFilter,
  resolveCreationTenant,
} from '../common/tenant-scope.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { CreateStoreDto, UpdateStoreDto } from './dto/store.dto.js';
import { StoresService } from './stores.service.js';

@Controller('stores')
export class StoresController {
  constructor(
    private readonly stores: StoresService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('super_admin', 'tenant_admin')
  async create(
    @Body() dto: CreateStoreDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    await this.tenants.findById(tenantId); // 404 for unknown tenants
    const store = await this.stores.create(dto, tenantId);
    this.audit.record({
      actor,
      tenantId,
      action: 'store.created',
      entityType: 'store',
      entityId: store.id,
      details: { name: store.name, city: store.city },
    });
    return store;
  }

  @Get()
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
    @Query('includeClosed') includeClosed?: string,
  ) {
    const filter = listTenantFilter(actor, tenantId);
    return this.stores.list(filter, {
      includeClosed: includeClosed === 'true',
    });
  }

  @Get(':id')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const store = await this.stores.findById(id);
    assertTenantAccess(actor, store.tenantId);
    return store;
  }

  @Patch(':id')
  @Roles('super_admin', 'tenant_admin')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStoreDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const store = await this.stores.findById(id);
    assertTenantAccess(actor, store.tenantId);
    const updated = await this.stores.update(id, dto);
    this.audit.record({
      actor,
      tenantId: store.tenantId,
      action: 'store.updated',
      entityType: 'store',
      entityId: id,
      details: { fields: definedKeys(dto), changes: definedEntries(dto) },
    });
    return updated;
  }
}
