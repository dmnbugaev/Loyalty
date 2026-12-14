import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  DefaultValuePipe,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { assertTenantAccess } from '../common/tenant-scope.js';
import { EmployeesService } from '../employees/employees.service.js';
import { MoyskladCatalogService } from '../imports/moysklad-catalog.service.js';
import { MembersService, type MemberCard } from '../members/members.service.js';
import { LedgerService } from './ledger.service.js';
import { TierProgressService } from './tier-progress.service.js';
import {
  AdjustDto,
  AccrualDto,
  AccrualPreviewDto,
  BasketLineDto,
  CancelRedemptionDto,
  RedemptionDto,
  RefundDto,
  RefundPurchaseDto,
} from './dto/ops.dto.js';
import { minPriceCapPoints } from './rules-engine.js';
import { IsString, Length } from 'class-validator';
import { VerificationService } from '../verification/verification.service.js';
import { Ip } from '@nestjs/common';
import { RateLimitService } from '../auth/rate-limit.service.js';

export class ConfirmRedemptionDto {
  @IsString()
  @Length(4, 12)
  code!: string;
}

/** Per-IP throttle for code confirmation attempts (brute-force guard on top of per-challenge limits). */
const CONFIRM_RATE_LIMIT = 30;
/** Per-IP throttle for manual resends. */
const RESEND_RATE_LIMIT = 10;

@Controller('ops')
export class OpsController {
  constructor(
    private readonly ledger: LedgerService,
    private readonly membersService: MembersService,
    private readonly employeesService: EmployeesService,
    private readonly audit: AuditService,
    private readonly verification: VerificationService,
    private readonly catalog: MoyskladCatalogService,
    private readonly tierProgress: TierProgressService,
    private readonly rate: RateLimitService,
  ) {}

  /** Maximum points the basket may absorb without breaking minimum prices. */
  private async computeMinPriceCap(
    tenantId: string,
    basket: BasketLineDto[],
  ): Promise<number> {
    const products = await this.catalog.byIdsForTenant(
      tenantId,
      basket.map((line) => line.productId),
    );
    const known = new Set(products.map((product) => product.id));
    const missing = basket.filter((line) => !known.has(line.productId));
    if (missing.length > 0) {
      throw new NotFoundException(
        'Некоторые товары корзины не найдены в каталоге МойСклад — обновите каталог',
      );
    }
    return minPriceCapPoints(
      basket,
      new Map(products.map((product) => [product.id, product.minPriceMinor])),
    );
  }

  @Post('accruals')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async accrue(
    @Body() dto: AccrualDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.resolveMember(
      actor,
      dto.memberId,
      dto.phone,
      dto.cardNumber,
    );
    assertTenantAccess(actor, card.member.tenantId);
    await this.assertStoreAccess(actor, dto.storeId);

    const result = await this.ledger.accrue({
      tenantId: card.member.tenantId,
      accountId: card.account.id,
      memberId: card.member.id,
      storeId: dto.storeId,
      employeeId: actor.id,
      amountMinor: dto.amountMinor,
      externalRef: dto.externalRef ?? null,
      basket: dto.basket ?? null,
      redemptionRequestId: dto.redemptionRequestId ?? null,
      purchasedAt: dto.purchasedAt ? new Date(dto.purchasedAt) : undefined,
      idempotencyKey: dto.idempotencyKey ?? null,
      source: actor.role === 'cashier' ? 'cashier_panel' : 'admin_panel',
    });
    if (!result.replay) {
      this.audit.record({
        actor,
        tenantId: card.member.tenantId,
        action: 'ops.accrual',
        entityType: 'member',
        entityId: card.member.id,
        details: {
          points: result.points,
          amountMinor: dto.amountMinor,
          storeId: dto.storeId,
          externalRef: dto.externalRef ?? null,
        },
      });
    }
    return result;
  }

  /**
   * «Рассчитать» in the РМК: the accrual estimate BEFORE the sale commits.
   * Server math is the single source of truth — active promotions override
   * the base rule exactly as they will at commit time, so the cashier never
   * sees one number and gets another.
   */
  @Post('accruals/preview')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  @HttpCode(HttpStatus.OK)
  async previewAccrual(
    @Body() dto: AccrualPreviewDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.resolveMember(
      actor,
      dto.memberId,
      dto.phone,
      dto.cardNumber,
    );
    assertTenantAccess(actor, card.member.tenantId);
    await this.assertStoreAccess(actor, dto.storeId);
    return this.ledger.previewAccrual({
      tenantId: card.member.tenantId,
      memberId: card.member.id,
      storeId: dto.storeId,
      amountMinor: dto.amountMinor,
    });
  }

  @Post('redemptions')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  @HttpCode(HttpStatus.CREATED)
  async createRedemption(
    @Body() dto: RedemptionDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.resolveMember(
      actor,
      dto.memberId,
      dto.phone,
      dto.cardNumber,
    );
    assertTenantAccess(actor, card.member.tenantId);
    await this.assertStoreAccess(actor, dto.storeId);

    // Minimum-price guard (ADR 0008): with a basket, points may not discount
    // any line below its MoySklad minimum. The cap is fixed on the request.
    let minPriceCapPoints: number | null = null;
    if (dto.basket && dto.basket.length > 0) {
      minPriceCapPoints = await this.computeMinPriceCap(
        card.member.tenantId,
        dto.basket,
      );
    }

    const { request, channel } = await this.verification.startRedemption({
      tenantId: card.member.tenantId,
      accountId: card.account.id,
      storeId: dto.storeId,
      employeeId: actor.id,
      purchaseAmountMinor: dto.purchaseAmountMinor,
      pointsRequested: dto.pointsRequested,
      basket: dto.basket,
      minPriceCapPoints,
      idempotencyKey: dto.idempotencyKey ?? null,
    });
    this.audit.record({
      actor,
      tenantId: card.member.tenantId,
      action: 'ops.redemption_requested',
      entityType: 'redemption_request',
      entityId: request.id,
      details: {
        memberId: card.member.id,
        pointsRequested: dto.pointsRequested,
        purchaseAmountMinor: dto.purchaseAmountMinor,
        storeId: dto.storeId,
        minPriceCapPoints,
        channel,
      },
    });
    return {
      id: request.id,
      status: request.status,
      pointsRequested: request.pointsRequested,
      minPriceCapPoints: request.minPriceCapPoints,
      expiresAt: request.expiresAt,
      channel,
      message: 'Код подтверждения отправлен покупателю',
    };
  }

  /** Cashier enters the code the member received in their messenger. */
  @Post('redemptions/:id/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmRedemption(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmRedemptionDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    if (!this.rate.hit(`otpconfirm:${ip}`, CONFIRM_RATE_LIMIT, 60 * 1000)) {
      throw new HttpException(
        'Too many requests',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const request = await this.ledger.findRequest(id);
    assertTenantAccess(actor, request.tenantId);
    return this.verification.confirm(id, dto.code, { ip });
  }

  @Post('redemptions/:id/resend')
  async resendRedemption(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    if (!this.rate.hit(`otpresend:${ip}`, RESEND_RATE_LIMIT, 60 * 1000)) {
      throw new HttpException(
        'Too many requests',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const request = await this.ledger.findRequest(id);
    assertTenantAccess(actor, request.tenantId);
    const result = await this.verification.resend(id);
    this.audit.record({
      actor,
      tenantId: request.tenantId,
      action: 'ops.redemption_code_resent',
      entityType: 'redemption_request',
      entityId: id,
      details: { channel: result.channel },
    });
    return { id, ...result, message: 'Новый код отправлен покупателю' };
  }

  @Get('redemptions/:id')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async getRedemption(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const request = await this.ledger.findRequest(id);
    assertTenantAccess(actor, request.tenantId);
    const otp = await this.verification.statusForRequest(id);
    return { ...request, otp };
  }

  @Post('redemptions/:id/cancel')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async cancelRedemption(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelRedemptionDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const request = await this.ledger.findRequest(id);
    assertTenantAccess(actor, request.tenantId);
    if (actor.role !== 'super_admin' && request.employeeId !== actor.id) {
      throw new ForbiddenException('Only the creator or an admin can cancel');
    }
    const cancelled = await this.ledger.cancelRedemption(
      id,
      dto.reason ?? null,
      {
        employeeId: actor.id,
        source: actor.role === 'cashier' ? 'cashier_panel' : 'admin_panel',
      },
    );
    this.audit.record({
      actor,
      tenantId: request.tenantId,
      action: 'ops.redemption_cancelled',
      entityType: 'redemption_request',
      entityId: id,
      details: {
        reason: dto.reason ?? null,
        // A cancelled CONFIRMED request means the spent points were returned
        // by a compensating ledger entry in the same transaction.
        compensated: request.status === 'confirmed',
      },
    });
    return cancelled;
  }

  @Post('refunds')
  @Roles('super_admin', 'tenant_admin')
  async refund(
    @Body() dto: RefundDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    // Tenant check must happen before the mutation.
    const existing = await this.ledger.findEntry(dto.accrualEntryId);
    const card = await this.membersService.findByAccountId(existing.accountId);
    assertTenantAccess(actor, card.member.tenantId);

    const entry = await this.ledger.refundAccrual(dto.accrualEntryId, {
      employeeId: actor.id,
      reason: dto.reason,
    });
    this.audit.record({
      actor,
      tenantId: card.member.tenantId,
      action: 'ops.refund',
      entityType: 'ledger_entry',
      entityId: entry.id,
      details: {
        accrualEntryId: dto.accrualEntryId,
        points: entry.points,
        reason: dto.reason,
      },
    });
    return entry;
  }

  @Post('adjustments')
  @Roles('super_admin', 'tenant_admin')
  async adjust(
    @Body() dto: AdjustDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const { accountId, tenantId } = await this.resolveAccount(
      dto.memberId,
      dto.accountId,
    );
    assertTenantAccess(actor, tenantId);
    const { entry, replay } = await this.ledger.adjust({
      tenantId,
      accountId,
      employeeId: actor.id,
      points: dto.points,
      reason: dto.reason,
      idempotencyKey: dto.idempotencyKey ?? null,
    });
    if (!replay) {
      this.audit.record({
        actor,
        tenantId,
        action: 'ops.adjustment',
        entityType: 'ledger_entry',
        entityId: entry.id,
        details: { points: dto.points, reason: dto.reason },
      });
    }
    return entry;
  }

  @Get('accounts/:memberId/entries')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async entries(
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit = 20,
  ) {
    const card = await this.membersService.findById(memberId);
    assertTenantAccess(actor, card.member.tenantId);
    return this.ledger.entriesForAccount(
      card.account.id,
      Math.max(1, page),
      Math.min(100, Math.max(1, limit)),
    );
  }

  /** Tier, live cashback percent and expiring lots — with amounts. */
  @Get('accounts/:memberId/progress')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async progress(
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(memberId);
    assertTenantAccess(actor, card.member.tenantId);
    return this.tierProgress.forAccount(
      card.member.tenantId,
      memberId,
      card.account.id,
    );
  }

  /** Client-card dashboard: spend, checks, ops, last purchase. */
  @Get('accounts/:memberId/summary')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async summary(
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    const card = await this.membersService.findById(memberId);
    assertTenantAccess(actor, card.member.tenantId);
    return this.ledger.accountSummary(memberId, card.account.id);
  }

  /** The member's purchases with refund state — the РМК «Возврат» picker. */
  @Get('accounts/:memberId/purchases')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async purchases(
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit = 20,
  ) {
    const card = await this.membersService.findById(memberId);
    assertTenantAccess(actor, card.member.tenantId);
    return this.ledger.purchasesForAccount(
      memberId,
      Math.max(1, page),
      Math.min(100, Math.max(1, limit)),
    );
  }

  /** Refund a purchase by amount or basket lines, Teyca-РМК style. */
  @Post('purchases/:purchaseId/refund')
  @Roles('super_admin', 'tenant_admin', 'manager', 'cashier')
  async refundPurchase(
    @Param('purchaseId', ParseUUIDPipe) purchaseId: string,
    @Body() dto: RefundPurchaseDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    // Tenant check must happen before the mutation.
    const purchase = await this.ledger.findPurchase(purchaseId);
    const card = await this.membersService.findById(purchase.memberId);
    assertTenantAccess(actor, card.member.tenantId);
    await this.assertStoreAccess(actor, purchase.storeId);

    const result = await this.ledger.refundPurchase(purchaseId, {
      employeeId: actor.id,
      amountMinor: dto.amountMinor,
      lines: dto.lines,
      reason: dto.reason,
      source: actor.role === 'cashier' ? 'cashier_panel' : 'admin_panel',
    });
    this.audit.record({
      actor,
      tenantId: card.member.tenantId,
      action: 'ops.purchase_refund',
      entityType: 'purchase',
      entityId: purchaseId,
      details: {
        amountMinor: result.refund.amountMinor,
        pointsReversed: result.refund.pointsReversed,
        pointsReturned: result.refund.pointsReturned,
        reason: dto.reason,
      },
    });
    return result;
  }

  private async resolveMember(
    actor: AuthenticatedEmployee,
    memberId?: string,
    phone?: string,
    cardNumber?: number,
  ): Promise<MemberCard> {
    if (memberId) {
      return this.membersService.findById(memberId);
    }
    const tenantId = actor.role === 'super_admin' ? null : actor.tenantId;
    if (phone) {
      if (!tenantId) {
        throw new NotFoundException('Super admin must use memberId');
      }
      const found = await this.membersService.findByPhone(tenantId, phone);
      if (found) return found;
      throw new NotFoundException('Member not found');
    }
    if (cardNumber) {
      if (!tenantId) {
        throw new NotFoundException('Super admin must use memberId');
      }
      const found = await this.membersService.findByCardNumber(
        tenantId,
        cardNumber,
      );
      if (found) return found;
      throw new NotFoundException('Member not found');
    }
    throw new NotFoundException('memberId, phone or cardNumber is required');
  }

  private async resolveAccount(
    memberId?: string,
    accountId?: string,
  ): Promise<{ accountId: string; tenantId: string }> {
    if (memberId) {
      const card = await this.membersService.findById(memberId);
      return { accountId: card.account.id, tenantId: card.member.tenantId };
    }
    if (accountId) {
      const card = await this.membersService.findByAccountId(accountId);
      return { accountId, tenantId: card.member.tenantId };
    }
    throw new NotFoundException('memberId or accountId is required');
  }

  /** Store access list: empty list means unrestricted. */
  private async assertStoreAccess(
    actor: AuthenticatedEmployee,
    storeId: string,
  ): Promise<void> {
    if (actor.role === 'super_admin') return;
    const access = await this.employeesService.storeAccess(actor.id);
    if (access.length > 0 && !access.includes(storeId)) {
      throw new ForbiddenException('No access to this store');
    }
  }
}
