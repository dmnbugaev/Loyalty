import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Query,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { definedEntries, definedKeys } from '../audit/audit-details.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { FULL_ACCESS_ROLES, HISTORY_ROLES, RMK_ROLES } from '../auth/roles.js';
import {
  assertTenantAccess,
  listTenantFilter,
} from '../common/tenant-scope.js';
import {
  SetMemberStatusDto,
  UpdateMemberDto,
} from './dto/member.dto.js';
import { MembersService, type MemberCard } from './members.service.js';

@Controller('members')
export class MembersController {
  constructor(
    private readonly membersService: MembersService,
    private readonly audit: AuditService,
  ) {}

  @Get('search')
  @Roles(...RMK_ROLES)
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
    if (actor.role === 'cashier') {
      if (name !== undefined || status !== undefined || (!phone && !card)) {
        throw new ForbiddenException('Cashiers may only search by exact phone or card number');
      }
      return this.searchCashier(actor, phone, card);
    }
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
  @Roles(...RMK_ROLES)
  async getById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(id);
    assertTenantAccess(actor, card.member.tenantId);
    if (actor.role !== 'cashier') return card;
    return {
      member: {
        id: card.member.id,
        phone: card.member.phone,
        cardNumber: card.member.cardNumber,
        firstName: card.member.firstName,
        lastName: card.member.lastName,
        middleName: card.member.middleName,
        status: card.member.status,
      },
      account: card.account,
      identities: card.identities.map((identity) => ({ provider: identity.provider })),
    };
  }

  private async searchCashier(
    actor: AuthenticatedEmployee,
    phone?: string,
    cardNumber?: string,
  ) {
    if (phone && cardNumber) {
      throw new BadRequestException('Use either phone or card number, not both');
    }
    if (!phone && (!cardNumber || !/^\d{7}$/.test(cardNumber))) {
      throw new BadRequestException('Card number must contain exactly 7 digits');
    }
    const card = phone
      ? await this.membersService.findByPhone(actor.tenantId as string, phone)
      : await this.membersService.findByCardNumber(
          actor.tenantId as string,
          Number(cardNumber),
        );
    const items = card ? [toCashierListItem(card)] : [];
    return { items, total: items.length, page: 1, limit: 1 };
  }

  @Patch(':id')
  @Roles(...FULL_ACCESS_ROLES)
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
  @Roles(...FULL_ACCESS_ROLES)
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

  /**
   * "Delete client" = anonymization (ADR 0025): personal data is erased, the
   * member row and the append-only ledger stay. Restricted to the roles that
   * also see audit history — this is the most destructive staff action.
   */
  @Delete(':id')
  @Roles(...HISTORY_ROLES)
  async anonymize(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(id);
    assertTenantAccess(actor, card.member.tenantId);
    await this.membersService.anonymize(id, actor);
    return this.membersService.findById(id);
  }
}

function toCashierListItem(card: MemberCard) {
  return {
    id: card.member.id,
    phone: card.member.phone,
    cardNumber: card.member.cardNumber,
    firstName: card.member.firstName,
    lastName: card.member.lastName,
    middleName: card.member.middleName,
    status: card.member.status,
    balancePoints: card.account.balancePoints,
  };
}
