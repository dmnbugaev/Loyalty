import { IsIn, IsObject, IsOptional, IsString, Length, Matches } from "class-validator";

export class CreateTenantDto {
  @IsString()
  @Length(2, 40)
  @Matches(/^[a-z0-9-]+$/, { message: "slug must be lowercase latin, digits and dashes" })
  slug!: string;

  @IsString()
  @Length(2, 120)
  name!: string;
}

export class UpdateTenantDto {
  @IsOptional()
  @IsString()
  @Length(2, 120)
  name?: string;

  @IsOptional()
  @IsIn(["active", "suspended"])
  status?: "active" | "suspended";

  /** Wholesale replace of network-level loyalty defaults. */
  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;
}
