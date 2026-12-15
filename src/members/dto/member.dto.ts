import { IsIn, IsOptional, IsString, Length, Matches, MaxLength } from "class-validator";

export class CreateMemberDto {
  @IsString()
  @Length(6, 20)
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  lastName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  firstName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  middleName?: string | null;

  /** ISO date YYYY-MM-DD. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "birthDate must be YYYY-MM-DD" })
  birthDate?: string | null;
}

export class UpdateMemberDto {
  /** Raw phone as typed; normalized to 7XXXXXXXXXX in the service. */
  @IsOptional()
  @IsString()
  @Length(6, 20)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  lastName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  firstName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  middleName?: string | null;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "birthDate must be YYYY-MM-DD" })
  birthDate?: string | null;
}

export class SetMemberStatusDto {
  @IsIn(["active", "blocked"])
  status!: "active" | "blocked";
}
