import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseIntPipe,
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
} from '../common/tenant-scope.js';
import {
  CreateMemberDto,
  SetMemberStatusDto,
  UpdateMemberDto,
} from './dto/member.dto.js';
import { MembersService } from './members.service.js';

@Controller('members')
export class MembersController {
  constructor(
    private readonly membersService: MembersService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() dto: CreateMemberDto,
    @Query('tenantId') tenantId: string | undefined,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const targetTenant =
      actor.role === 'super_admin' ? tenantId : (actor.tenantId as string);
    if (!targetTenant) {
      throw new NotFoundException('tenantId is required');
    }
    const card = await this.membersService.create(
      dto,
      targetTenant,
      'admin_panel',
    );
    this.audit.record({
      actor,
      tenantId: targetTenant,
      action: 'member.created',
      entityType: 'member',
      entityId: card.member.id,
      details: {
        phone: card.member.phone,
        cardNumber: card.member.cardNumber,
        firstName: card.member.firstName,
        lastName: card.member.lastName,
        source: 'admin_panel',
      },
    });
    return card;
  }

  @Get('search')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async search(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('phone') phone?: string,
    @Query('name') name?: string,
    @Query('status') status?: 'active' | 'blocked',
    @Query('card') card?: string,
    @Query('tenantId') tenantId?: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit = 20,
  ) {
    const cardNumber = card ? Number.parseInt(card, 10) : undefined;
    return this.membersService.search(listTenantFilter(actor, tenantId), {
      phone,
      name,
      status,
      ...(Number.isInteger(cardNumber) ? { cardNumber } : {}),
      page: Math.max(1, page),
      limit: Math.min(100, Math.max(1, limit)),
    });
  }

  @Get(':id')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(id);
    assertTenantAccess(actor, card.member.tenantId);
    return card;
  }

  @Patch(':id')
  @Roles('super_admin', 'tenant_admin', 'manager')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMemberDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(id);
    assertTenantAccess(actor, card.member.tenantId);
    await this.membersService.update(id, dto);
    this.audit.record({
      actor,
      tenantId: card.member.tenantId,
      action: 'member.updated',
      entityType: 'member',
      entityId: id,
      details: { fields: definedKeys(dto), changes: definedEntries(dto) },
    });
    return this.membersService.findById(id);
  }

  @Patch(':id/status')
  @Roles('super_admin', 'tenant_admin')
  async setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetMemberStatusDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(id);
    assertTenantAccess(actor, card.member.tenantId);
    await this.membersService.setStatus(id, dto.status);
    this.audit.record({
      actor,
      tenantId: card.member.tenantId,
      action: 'member.status_changed',
      entityType: 'member',
      entityId: id,
      details: { from: card.member.status, to: dto.status },
    });
    return { id, status: dto.status };
  }
}
