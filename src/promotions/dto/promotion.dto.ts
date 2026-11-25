import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
} from "class-validator";
import { Type } from "class-transformer";
import { ValidateNested } from "class-validator";
import { COMBINATION_MODES, type CombinationMode } from "../promotion-combination.js";

export const PROMOTION_STATUSES = [
  "draft",
  "scheduled",
  "active",
  "suspended",
  "finished",
  "archived",
] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

export class PromotionRuleDto {
  @IsString()
  @Length(2, 60)
  ruleType!: string;

  @IsObject()
  parameters!: Record<string, unknown>;
}

export class CreatePromotionDto {
  @IsString()
  @Length(2, 140)
  title!: string;

  @IsOptional()
  @IsString()
  @Length(0, 2000)
  description?: string;

  @IsOptional()
  @IsString()
  startsAt?: string;

  @IsOptional()
  @IsString()
  endsAt?: string;

  @IsOptional()
  @IsString()
  timezone?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;

  /** Stacking mode (ADR 0011): none = exclusive, all = with everything, selected = combinesWith list. */
  @IsOptional()
  @IsIn(COMBINATION_MODES)
  combinationMode?: CombinationMode;

  /** Partner promotion ids; required non-empty when combinationMode is "selected". */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  combinesWith?: string[];

  @IsOptional()
  @IsObject()
  limits?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  audience?: Record<string, unknown>;

  /** Empty array = all stores of the network. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID(undefined, { each: true })
  storeIds?: string[];

  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PromotionRuleDto)
  rules!: PromotionRuleDto[];
}

export class UpdatePromotionDto {
  @IsOptional()
  @IsString()
  @Length(2, 140)
  title?: string;

  @IsOptional()
  @IsString()
  @Length(0, 2000)
  description?: string;

  @IsOptional()
  @IsString()
  startsAt?: string | null;

  @IsOptional()
  @IsString()
  endsAt?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;

  /** Stacking mode (ADR 0011): none = exclusive, all = with everything, selected = combinesWith list. */
  @IsOptional()
  @IsIn(COMBINATION_MODES)
  combinationMode?: CombinationMode;

  /** Partner promotion ids; required non-empty when the resulting mode is "selected". */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  combinesWith?: string[];

  @IsOptional()
  @IsObject()
  limits?: Record<string, unknown>;

  @IsOptional()
  @IsObject()
  audience?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID(undefined, { each: true })
  storeIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PromotionRuleDto)
  rules?: PromotionRuleDto[];
}

export class SetPromotionStatusDto {
  @IsIn(PROMOTION_STATUSES)
  status!: PromotionStatus;
}
