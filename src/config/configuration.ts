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

export const otpConfig = registerAs("otp", () => ({
  encryptionKey: process.env.OTP_ENCRYPTION_KEY ?? "",
  hmacSecret: process.env.OTP_HMAC_SECRET ?? "",
  /**
   * Temporary kill switch (docs/operations/OTP-CONFIRMATION-BYPASS.md):
   * "true" confirms redemptions without a code at creation and lets
   * registration confirms accept any code. Default "false" — codes on.
   */
  confirmationDisabled: process.env.OTP_CONFIRMATION_DISABLED === "true",
}));

export const devVerificationConfig = registerAs("devVerification", () => ({
  console: process.env.DEV_VERIFICATION_CONSOLE === "true",
}));

/**
 * МТС Exolve voice OTP channel (ADR 0024): one account for both networks,
 * so the API key and the rented sender number are global, not per-tenant.
 * Empty values fail lazily at send time with a clear delivery error, like
 * the per-tenant bot tokens.
 */
export const exolveConfig = registerAs("exolve", () => ({
  apiKey: process.env.EXOLVE_API_KEY?.trim() ?? "",
  sourceNumber: process.env.EXOLVE_SOURCE_NUMBER?.trim() ?? "",
  /** Voice id per Exolve SynthesisSettings (1 = Алёна). */
  voice: process.env.EXOLVE_VOICE
    ? Number.parseInt(process.env.EXOLVE_VOICE, 10)
    : 1,
  /** Speech speed 0.1–3.0. */
  speed: process.env.EXOLVE_SPEED ? Number(process.env.EXOLVE_SPEED) : 1,
  /** Voice calls are paid: per-phone hourly guard in the delivery worker. */
  callsPerPhonePerHour: process.env.EXOLVE_CALLS_PER_PHONE_PER_HOUR
    ? Number.parseInt(process.env.EXOLVE_CALLS_PER_PHONE_PER_HOUR, 10)
    : 5,
}));

/**
 * Per-network service tokens for website backends:
 * WEBSITE_API_TOKEN_<SLUG> → tokens.<slug>. Secrets live in env only.
 */
export const serviceTokensConfig = registerAs("serviceTokens", () => {
  const prefix = "WEBSITE_API_TOKEN_";
  const tokens: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(prefix) && value && value.trim()) {
      tokens[key.slice(prefix.length).toLowerCase().replace(/_/g, "-")] = value.trim();
    }
  }
  return { tokens };
});

/**
 * MoySklad Vendor API (private loyalty solution, <loyaltyApi/>): the app
 * draft in the developer cabinet issues appId/appUid/secretKey; the base
 * is our public HTTPS host the loyalty settings and the descriptor point to.
 */
export const msVendorAppConfig = registerAs("msVendorApp", () => ({
  appId: process.env.MS_VENDOR_APP_ID?.trim() ?? "",
  appUid: process.env.MS_VENDOR_APP_UID?.trim() ?? "",
  secret: process.env.MS_VENDOR_APP_SECRET?.trim() ?? "",
  /** Unicode or punycode host, e.g. https://loyalty.прохук.рф */
  publicBase: process.env.MS_VENDOR_APP_PUBLIC_BASE?.trim() ?? "",
}));
