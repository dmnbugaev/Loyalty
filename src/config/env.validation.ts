import { plainToInstance } from "class-transformer";
import {
  IsDefined,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Min,
  validateSync,
} from "class-validator";

/** Environment variables the app refuses to boot without (see nestjs-patterns). */
class Env {
  @IsDefined()
  @IsString()
  DATABASE_URL!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  PORT?: number;

  @IsDefined()
  @IsString()
  JWT_SECRET!: string;

  @IsOptional()
  @IsString()
  JWT_EXPIRES_IN?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  AUTH_RATE_LIMIT_MAX?: number;

  @IsOptional()
  @IsInt()
  @Min(1000)
  AUTH_RATE_LIMIT_WINDOW_MS?: number;

  @IsDefined()
  @IsString()
  OTP_ENCRYPTION_KEY!: string;

  @IsDefined()
  @IsString()
  OTP_HMAC_SECRET!: string;

  /** Temporary OTP kill switch, see docs/operations/OTP-CONFIRMATION-BYPASS.md. */
  @IsOptional()
  @IsIn(["true", "false", ""])
  OTP_CONFIRMATION_DISABLED?: string;

  @IsOptional()
  @IsIn(["true", "false", ""])
  DEV_VERIFICATION_CONSOLE?: string;
}

/** Validates the whole env at boot instead of failing lazily per request. */
export function validateEnv(raw: Record<string, unknown>): Record<string, unknown> {
  const env = plainToInstance(Env, raw, { enableImplicitConversion: true });
  const errors = validateSync(env, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw new Error(
      `Invalid environment: ${errors.map((e) => e.toString()).join("; ")}`,
    );
  }
  return env as unknown as Record<string, unknown>;
}
