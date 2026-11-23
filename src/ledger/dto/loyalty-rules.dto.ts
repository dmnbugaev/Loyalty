import { IsIn, IsInt, IsObject, IsOptional, IsString, Length, Max, Min } from "class-validator";

export const RULE_TYPES = [
  "accrual_percent",
  "tiered_cashback",
  "redemption_cap",
  "welcome_bonus",
] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export class CreateLoyaltyRuleDto {
  @IsString()
  @Length(2, 120)
  name!: string;

  @IsIn(RULE_TYPES)
  ruleType!: RuleType;

  /** Shape is validated per rule type in the service. */
  @IsObject()
  parameters!: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;
}

export class UpdateLoyaltyRuleDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  name?: string;

  @IsOptional()
  @IsObject()
  parameters?: Record<string, unknown>;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  priority?: number;
}

export class UpdateLoyaltyRuleStatusDto {
  @IsIn(["draft", "active", "archived"])
  status!: "draft" | "active" | "archived";
}
