import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, MinLength } from "class-validator";
import { EMPLOYEE_ROLES, type EmployeeRole } from "../../auth/roles.js";

export class CreateEmployeeDto {
  @IsString()
  @Length(3, 64)
  @Matches(/^[a-zA-Z0-9_.-]+$/, { message: "login must be latin letters, digits, dots, dashes or underscores" })
  login!: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password!: string;

  @IsString()
  @Length(2, 120)
  fullName!: string;

  @IsIn(EMPLOYEE_ROLES)
  role!: EmployeeRole;

  /** Required for every role except super_admin. */
  @IsOptional()
  @IsUUID()
  tenantId?: string | null;
}
