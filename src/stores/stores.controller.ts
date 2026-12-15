import {
  Body,
  Controller,
  ForbiddenException,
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
import { FULL_ACCESS_ROLES, OFFICE_ROLES } from '../auth/roles.js';
import {
  assertTenantAccess,
  listTenantFilter,
  resolveCreationTenant,
} from '../common/tenant-scope.js';
import { TenantsService } from '../tenants/tenants.service.js';
import { EmployeesService } from '../employees/employees.service.js';
import { CreateStoreDto, UpdateStoreDto } from './dto/store.dto.js';
import { StoresService } from './stores.service.js';

@Controller('stores')
export class StoresController {
  constructor(
    private readonly stores: StoresService,
    private readonly tenants: TenantsService,
    private readonly employees: EmployeesService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles(...FULL_ACCESS_ROLES)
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
  @Roles(...OFFICE_ROLES, 'cashier')
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
    @Query('includeClosed') includeClosed?: string,
  ) {
    const filter = listTenantFilter(actor, tenantId);
    const rows = await this.stores.list(filter, {
      includeClosed: includeClosed === 'true' && actor.role !== 'cashier',
    });
    if (actor.role !== 'cashier') return rows;
    const assigned = await this.employees.storeAccess(actor.id);
    return rows.filter((store) => assigned.includes(store.id));
  }

  @Get(':id')
  @Roles(...OFFICE_ROLES, 'cashier')
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const store = await this.stores.findById(id);
    assertTenantAccess(actor, store.tenantId);
    if (actor.role === 'cashier') {
      const assigned = await this.employees.storeAccess(actor.id);
      if (store.status !== 'active' || !assigned.includes(store.id)) {
        throw new ForbiddenException('No access to this store');
      }
    }
    return store;
  }

  @Patch(':id')
  @Roles(...FULL_ACCESS_ROLES)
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
