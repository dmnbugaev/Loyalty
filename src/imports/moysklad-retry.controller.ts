import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
} from '@nestjs/common';
import { IsBoolean, IsOptional, IsUUID } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { FULL_ACCESS_ROLES } from '../auth/roles.js';
import { resolveCreationTenant } from '../common/tenant-scope.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { MEMBER_MOYSKLAD_SYNC_EVENT } from './moysklad-counterparty-sync.service.js';

export class RetryMemberSyncDto {
  /** Super admins name the network; tenant admins are locked to their own. */
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  /** Default true: the report only lists what would be retried. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

/**
 * Scoped recovery of failed member→MoySklad counterparty pushes (ADR 0014):
 * after the root cause is fixed (e.g. the create-412 recovery deployed), the
 * failed member.sync_moysklad outbox events of ONE tenant are reset to
 * pending and the worker re-delivers them. Only this event type is exposed —
 * OTP and discount deliveries have their own lifecycles and are never
 * touched here. The handler is idempotent (link writes re-check ownership
 * under the advisory lock), so re-delivery is safe.
 */
@Controller('moysklad/member-sync')
@Roles(...FULL_ACCESS_ROLES)
export class MoyskladRetryController {
  constructor(
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  @Post('retry')
  @HttpCode(HttpStatus.OK)
  async retry(
    @Body() dto: RetryMemberSyncDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Ip() ip: string,
  ) {
    const tenantId = resolveCreationTenant(actor, dto.tenantId);
    const report = await this.outbox.retryFailed(MEMBER_MOYSKLAD_SYNC_EVENT, {
      tenantId,
      dryRun: dto.dryRun,
    });
    await this.audit.recordAsync({
      tenantId,
      actor,
      action: 'moysklad.member_sync_retry',
      entityType: 'tenant',
      entityId: tenantId,
      details: {
        dryRun: report.dryRun,
        matched: report.matched,
        retried: report.retried,
        eventIds: report.items.map((item) => item.id),
      },
      ip,
    });
    return report;
  }
}
