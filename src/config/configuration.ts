import { registerAs } from "@nestjs/config";

export const appConfig = registerAs("app", () => ({
  port: Number.parseInt(process.env.PORT ?? "3000", 10),
}));

export const databaseConfig = registerAs("database", () => ({
  url: process.env.DATABASE_URL ?? "",
}));

export const jwtConfig = registerAs("jwt", () => ({
  secret: process.env.JWT_SECRET ?? "",
  expiresIn: process.env.JWT_EXPIRES_IN ?? "8h",
}));

export const authRateLimitConfig = registerAs("authRateLimit", () => ({
  max: process.env.AUTH_RATE_LIMIT_MAX
    ? Number.parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10)
    : 10,
  windowMs: process.env.AUTH_RATE_LIMIT_WINDOW_MS
    ? Number.parseInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS, 10)
    : 15 * 60 * 1000,
}));
