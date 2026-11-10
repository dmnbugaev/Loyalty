import { plainToInstance } from "class-transformer";
import { IsDefined, IsInt, IsOptional, IsString, Min, validateSync } from "class-validator";

/** Environment variables the app refuses to boot without (see nestjs-patterns). */
class Env {
  @IsDefined()
  @IsString()
  DATABASE_URL!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  PORT?: number;

  @IsOptional()
  @IsString()
  JWT_SECRET?: string;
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
