/**
 * Runs before every e2e test file: point the app at the test database and
 * bring its schema up to date. Must execute before AppModule is imported.
 */
process.env.DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? "postgresql://dmitriy@localhost:5433/loyalty_test";
process.env.JWT_SECRET ??= "test-secret-0123456789abcdef0123456789abcdef";
process.env.AUTH_RATE_LIMIT_MAX = "3";
process.env.AUTH_RATE_LIMIT_WINDOW_MS = "60000";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  await migrate(drizzle(client), { migrationsFolder: "drizzle" });
} finally {
  await client.end();
}
