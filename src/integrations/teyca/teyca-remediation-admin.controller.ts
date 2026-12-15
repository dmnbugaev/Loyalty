import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  IsBoolean,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../../auth/decorators/current-employee.decorator.js';
import { Roles } from '../../auth/decorators/roles.decorator.js';
import { FULL_ACCESS_ROLES } from '../../auth/roles.js';
import { resolveCreationTenant } from '../../common/tenant-scope.js';
import { TeycaRemediationService } from './teyca-remediation.service.js';

export class TeycaRemediationOperationDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @Matches(/^teyca-op-[0-9a-f]{32}$/)
  operationId!: string;

  @IsString()
  @Length(8, 128)
  idempotencyKey!: string;

  @Matches(/^[0-9a-f]{64}$/)
  inputHash!: string;

  @IsString()
  @Length(1, 128)
  userId!: string;

  @Matches(/^7[0-9]{10}$/)
  phone!: string;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  acceptedBonus!: number;

  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  memberId!: string | null;

  @IsBoolean()
  createMember!: boolean;

  @IsInt()
  @Min(0)
  expectedBalance!: number;

  @IsInt()
  @Min(0)
  targetBalance!: number;

  @IsInt()
  delta!: number;

  @IsObject()
  expectedExternalRefs!: Record<string, unknown>;

  @IsObject()
  mirrorAfter!: Record<string, number>;
}

@Controller('teyca/remediations')
@Roles(...FULL_ACCESS_ROLES)
export class TeycaRemediationAdminController {
  constructor(private readonly remediation: TeycaRemediationService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  execute(
    @Body() dto: TeycaRemediationOperationDto,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    return this.remediation.execute({
      tenantId: resolveCreationTenant(actor, dto.tenantId),
      operationId: dto.operationId,
      idempotencyKey: dto.idempotencyKey,
      inputHash: dto.inputHash,
      userId: dto.userId,
      phone: dto.phone,
      acceptedBonus: dto.acceptedBonus,
      memberId: dto.memberId,
      createMember: dto.createMember,
      expectedBalance: dto.expectedBalance,
      targetBalance: dto.targetBalance,
      delta: dto.delta,
      expectedExternalRefs: dto.expectedExternalRefs,
      mirrorAfter: dto.mirrorAfter,
    });
  }

  @Get(':operationId')
  get(
    @Param('operationId') operationId: string,
    @CurrentEmployee() actor: AuthenticatedEmployee,
  ) {
    return this.remediation.getForActor(operationId, actor);
  }
}
