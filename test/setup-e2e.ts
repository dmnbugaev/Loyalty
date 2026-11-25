/**
 * Runs before every e2e test file: point the app at the test database and
 * bring its schema up to date. Must execute before AppModule is imported.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? "postgresql://dmitriy@localhost:5433/loyalty_test";
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef";
process.env.AUTH_RATE_LIMIT_MAX = "3";
process.env.AUTH_RATE_LIMIT_WINDOW_MS = "60000";
process.env.OTP_ENCRYPTION_KEY ??= "1111111111111111111111111111111111111111111111111111111111111111";
process.env.OTP_HMAC_SECRET ??= "2222222222222222222222222222222222222222222222222222222222222222";
process.env.TELEGRAM_BOT_TOKEN_PROHOOK ??= "7000000001:TEST-token-for-e2e";
process.env.WEBSITE_API_TOKEN_PROHOOK ??= "website-test-token-prohook";
// Hermeticity: the developer's real .env may carry live network tokens.
// process.env wins over the .env file (dotenv does not override), so pin
// the values the suites reason about: no Bunker bot token (tenant-scoping
// test expects the honest "not configured" failure) and a test-only Bunker
// service token (cross-network request must fail token comparison).
process.env.TELEGRAM_BOT_TOKEN_BUNKER = "";
process.env.WEBSITE_API_TOKEN_BUNKER = "website-test-token-bunker";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
} finally {
  await client.end();
}
