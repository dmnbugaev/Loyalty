import {
  ArrayMaxSize,
  IsDateString,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";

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

/** One basket line for the minimum-price check (ADR 0008). */
export class BasketLineDto {
  /** moysklad_products.id from the catalog picker. */
  @IsUUID()
  productId!: string;

  @IsInt()
  @Min(1)
  @Max(1000)
  qty!: number;

  /** Actual selling price per unit, kopecks. */
  @IsInt()
  @Min(1)
  unitPriceMinor!: number;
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

  /**
   * Optional basket. When given, points may not discount any line below
   * its MoySklad minimum price (the failure Teyca was known for).
   */
  @IsOptional()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BasketLineDto)
  basket?: BasketLineDto[];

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
