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
import { CreateEmployeeDto } from './dto/create-employee.dto.js';
import {
  SetPasswordDto,
  SetStoreAccessDto,
  UpdateEmployeeStatusDto,
} from './dto/update-employee.dto.js';
import { EmployeesService } from './employees.service.js';

@Controller('employees')
export class EmployeesController {
  constructor(
    private readonly employeesService: EmployeesService,
    private readonly tenants: TenantsService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('super_admin', 'tenant_admin')
  async create(
    @Body() dto: CreateEmployeeDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const tenantId =
      dto.role === 'super_admin'
        ? null
        : resolveCreationTenant(actor, dto.tenantId);
    if (tenantId) await this.tenants.findById(tenantId);
    // Tenant admins may only create staff-level employees in their network.
    if (
      actor.role === 'tenant_admin' &&
      (dto.role === 'super_admin' || dto.role === 'tenant_admin')
    ) {
      throw new ForbiddenException(
        'Tenant admins can only create managers and cashiers',
      );
    }
    const created = await this.employeesService.create({
      login: dto.login,
      password: dto.password,
      fullName: dto.fullName,
      role: dto.role,
      tenantId,
    });
    this.audit.record({
      actor,
      tenantId,
      action: 'employee.created',
      entityType: 'employee',
      entityId: created.id,
      details: {
        login: created.login,
        fullName: created.fullName,
        role: created.role,
      },
    });
    return created;
  }

  @Get()
  @Roles('super_admin', 'tenant_admin', 'manager')
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.employeesService.list(listTenantFilter(actor, tenantId));
  }

  @Patch(':id/status')
  @Roles('super_admin', 'tenant_admin')
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEmployeeStatusDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const target = await this.employeesService.findById(id);
    if (!target) throw new ForbiddenException();
    assertTenantAccess(actor, target.tenantId);
    if (target.role === 'super_admin' && actor.role !== 'super_admin') {
      throw new ForbiddenException();
    }
    await this.employeesService.updateStatus(id, dto.status);
    this.audit.record({
      actor,
      tenantId: target.tenantId,
      action: 'employee.status_changed',
      entityType: 'employee',
      entityId: id,
      details: { login: target.login, from: target.status, to: dto.status },
    });
    return { id, status: dto.status };
  }

  @Patch(':id/password')
  @Roles('super_admin', 'tenant_admin')
  async setPassword(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetPasswordDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const target = await this.employeesService.findById(id);
    if (!target) throw new ForbiddenException();
    assertTenantAccess(actor, target.tenantId);
    await this.employeesService.setPassword(id, dto.newPassword);
    this.audit.record({
      actor,
      tenantId: target.tenantId,
      action: 'employee.password_set',
      entityType: 'employee',
      entityId: id,
      details: { login: target.login },
    });
    return { id, ok: true };
  }

  @Patch(':id/stores')
  @Roles('super_admin', 'tenant_admin')
  async setStoreAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetStoreAccessDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const target = await this.employeesService.findById(id);
    if (!target) throw new ForbiddenException();
    assertTenantAccess(actor, target.tenantId);
    await this.employeesService.setStoreAccess(id, dto.storeIds);
    this.audit.record({
      actor,
      tenantId: target.tenantId,
      action: 'employee.store_access_set',
      entityType: 'employee',
      entityId: id,
      details: { login: target.login, storeIds: dto.storeIds },
    });
    return { id, storeIds: dto.storeIds };
  }
}
