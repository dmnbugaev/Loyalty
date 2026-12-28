import {
  ArrayMaxSize,
  ArrayMinSize,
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
  registerDecorator,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ValidateNested } from 'class-validator';
import {
  COMBINATION_MODES,
  type CombinationMode,
} from '../promotion-combination.js';

export const PROMOTION_STATUSES = [
  'draft',
  'scheduled',
  'active',
  'suspended',
  'finished',
  'archived',
] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

/**
 * BIZ-11: promotion borders are absolute instants, so a period bound is
 * either a calendar date (an unambiguous instant at midnight) or an ISO 8601
 * date-time WITH an explicit offset (Z or ±hh:mm) — the format every real
 * client sends (.toISOString() from the admin UI and the seed scripts). A
 * naive local time would depend on the server's timezone and is rejected.
 */
const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

function isAbsoluteInstant(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (ISO_DATE_ONLY.test(value)) return true;
  return (
    HAS_OFFSET.test(value.trim()) && !Number.isNaN(new Date(value).getTime())
  );
}

const IsPeriodInstant = (field: 'startsAt' | 'endsAt'): PropertyDecorator =>
  function (target: object, propertyKey: string | symbol): void {
    registerDecorator({
      name: 'isPeriodInstant',
      target: target.constructor,
      propertyName: String(propertyKey),
      constraints: [],
      validator: {
        validate: isAbsoluteInstant,
        defaultMessage: () =>
          `${field}: некорректная дата — ожидается ISO 8601 с указанием смещения (например 2026-12-31T23:59:59Z) или дата в формате YYYY-MM-DD`,
      },
    });
  };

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

  /** ISO 8601 (the admin UI and seed scripts send .toISOString() / date-only). */
  @IsOptional()
  @IsPeriodInstant('startsAt')
  startsAt?: string;

  @IsOptional()
  @IsPeriodInstant('endsAt')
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

  /** Receipt-level trigger conditions (ADR 0023). */
  @IsOptional()
  @IsObject()
  conditions?: Record<string, unknown>;

  /** Empty array = all stores of the network. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID(undefined, { each: true })
  storeIds?: string[];

  @IsArray()
  @ArrayMinSize(1)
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

  /** ISO 8601; null clears the bound. */
  @IsOptional()
  @IsPeriodInstant('startsAt')
  startsAt?: string | null;

  @IsOptional()
  @IsPeriodInstant('endsAt')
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

  /** Receipt-level trigger conditions (ADR 0023). */
  @IsOptional()
  @IsObject()
  conditions?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(100)
  @IsUUID(undefined, { each: true })
  storeIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => PromotionRuleDto)
  rules?: PromotionRuleDto[];
}

export class SetPromotionStatusDto {
  @IsIn(PROMOTION_STATUSES)
  status!: PromotionStatus;
}

export class PromotionListQueryDto {
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @IsOptional()
  @IsIn(PROMOTION_STATUSES)
  status?: PromotionStatus;

  /** Free-text search: promotion title or a product (name/article/external id). */
  @IsOptional()
  @IsString()
  @Length(1, 100)
  query?: string;
}
