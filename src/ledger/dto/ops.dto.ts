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
import { MAX_REDEMPTION_POINTS_PER_CHECK } from "../rules-engine.js";

export class AccrualDto {
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsString()
  @Length(6, 20)
  phone?: string;

  /** Member card number typed/scanned at the workstation (ADR 0010). */
  @IsOptional()
  @IsInt()
  @Min(1000000)
  @Max(9999999)
  cardNumber?: number;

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

  /**
   * Basket lines recorded with the purchase (cashier workstation sales);
   * required for later product-based refunds.
   */
  @IsOptional()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BasketLineDto)
  basket?: BasketLineDto[];

  /**
   * Confirmed redemption that belonged to this sale (cashier station): the
   * purchase is linked back to it so a refund can return the spent points.
   */
  @IsOptional()
  @IsUUID()
  redemptionRequestId?: string;

  @IsOptional()
  @IsDateString()
  purchasedAt?: string;

  @IsOptional()
  @IsString()
  @Length(8, 128)
  idempotencyKey?: string;
}

/** Accrual estimate before committing the sale (cashier «Рассчитать»). */
export class AccrualPreviewDto {
  @IsOptional()
  @IsUUID()
  memberId?: string;

  @IsOptional()
  @IsString()
  @Length(6, 20)
  phone?: string;

  /** Member card number typed/scanned at the workstation (ADR 0010). */
  @IsOptional()
  @IsInt()
  @Min(1000000)
  @Max(9999999)
  cardNumber?: number;

  @IsUUID()
  storeId!: string;

  /** Purchase amount in kopecks. */
  @IsInt()
  @Min(1)
  amountMinor!: number;

  /**
   * Basket lines for the promotion preview — the same lines the accrual will
   * record, so product-conditional promotions (ADR 0023) preview exactly as
   * they will commit.
   */
  @IsOptional()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => BasketLineDto)
  basket?: BasketLineDto[];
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

  /** Member card number typed/scanned at the workstation (ADR 0010). */
  @IsOptional()
  @IsInt()
  @Min(1000000)
  @Max(9999999)
  cardNumber?: number;

  @IsUUID()
  storeId!: string;

  @IsInt()
  @Min(1)
  purchaseAmountMinor!: number;

  @IsInt()
  @Min(1)
  @Max(MAX_REDEMPTION_POINTS_PER_CHECK)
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

/** One returned basket line of a product-based refund (РМК «Возврат»). */
export class RefundLineDto {
  @IsUUID()
  productId!: string;

  /** Units returned; 0 lines are simply omitted by the client. */
  @IsInt()
  @Min(1)
  @Max(1000)
  qty!: number;
}

/** Refund a purchase by amount or by basket lines, Teyca-РМК style. */
export class RefundPurchaseDto {
  /** Return amount in kopecks; mutually exclusive with lines. */
  @IsOptional()
  @IsInt()
  @Min(1)
  amountMinor?: number;

  /** Product lines to return; the amount is computed from the basket. */
  @IsOptional()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => RefundLineDto)
  lines?: RefundLineDto[];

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

  /**
   * Deterministic key for scripted corrections (e.g. the Bunker
   * reconciliation): a retried or concurrent request replays the existing
   * entry instead of applying the delta twice.
   */
  @IsOptional()
  @IsString()
  @Length(8, 128)
  idempotencyKey?: string;

  /**
   * Burn deadline for a POSITIVE adjustment (ADR 0023, campaign accruals):
   * the lot expires at this instant instead of the global lot policy.
   * At most 180 days ahead; the controller enforces the window.
   */
  @IsOptional()
  @IsDateString()
  expiresAt?: string;
}

export class CancelRedemptionDto {
  @IsOptional()
  @IsString()
  @Length(3, 200)
  reason?: string;
}
