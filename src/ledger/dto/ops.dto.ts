import {
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  MinLength,
} from "class-validator";

export class AccrualDto {
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsString()
  @Length(6, 20)
  phone?: string;

  @IsUUID()
  storeId!: string;

  /** Purchase amount in kopecks. */
  @IsInt()
  @Min(1)
  amountMinor!: number;

  /** Receipt number or another sale identifier. */
  @IsOptional()
  @IsString()
  @Length(1, 64)
  externalRef?: string;

  @IsOptional()
  @IsDateString()
  purchasedAt?: string;

  @IsOptional()
  @IsString()
  @Length(8, 128)
  idempotencyKey?: string;
}

export class RedemptionDto {
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsString()
  @Length(6, 20)
  phone?: string;

  @IsUUID()
  storeId!: string;

  @IsInt()
  @Min(1)
  purchaseAmountMinor!: number;

  @IsInt()
  @Min(1)
  pointsRequested!: number;

  @IsOptional()
  @IsString()
  @Length(8, 128)
  idempotencyKey?: string;
}

export class RefundDto {
  @IsUUID()
  accrualEntryId!: string;

  @IsString()
  @MinLength(5)
  @Length(5, 500)
  reason!: string;
}

export class AdjustDto {
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsUUID()
  accountId?: string;

  @IsInt()
  @Min(-1_000_000)
  @Max(1_000_000)
  points!: number;

  @IsString()
  @MinLength(5)
  @Length(5, 500)
  reason!: string;
}

export class CancelRedemptionDto {
  @IsOptional()
  @IsString()
  @Length(3, 200)
  reason?: string;
}
