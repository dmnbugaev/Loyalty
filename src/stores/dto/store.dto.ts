import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
} from "class-validator";

export class CreateStoreDto {
  /** Required for super admins; ignored (validated) for tenant employees. */
  @IsOptional()
  @IsUUID()
  tenantId?: string;

  @IsString()
  @Length(2, 120)
  name!: string;

  @IsString()
  @Length(4, 200)
  address!: string;

  @IsString()
  @Length(2, 80)
  city!: string;

  /** MoySklad store UUID when the point exists there. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  externalId?: string | null;
}

export class UpdateStoreDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  name?: string;

  @IsOptional()
  @IsString()
  @Length(4, 200)
  address?: string;

  @IsOptional()
  @IsString()
  @Length(2, 80)
  city?: string;

  @IsOptional()
  @IsIn(["active", "closed"])
  status?: "active" | "closed";

  @IsOptional()
  @IsString()
  @MaxLength(64)
  externalId?: string | null;
}
