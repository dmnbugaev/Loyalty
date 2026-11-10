import { ArrayUnique, IsArray, IsIn, IsString, IsUUID, MinLength, MaxLength } from "class-validator";

export class UpdateEmployeeStatusDto {
  @IsIn(["active", "disabled"])
  status!: "active" | "disabled";
}

export class SetPasswordDto {
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  newPassword!: string;
}

export class SetStoreAccessDto {
  @IsArray()
  @IsUUID(undefined, { each: true })
  @ArrayUnique()
  storeIds!: string[];
}
