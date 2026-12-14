/**
 * Runs before every e2e test file: point the app at the test database and
 * bring its schema up to date. Must execute before AppModule is imported.
 */
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.DATABASE_URL_TEST ??
  'postgresql://dmitriy@localhost:5433/loyalty_test';
process.env.JWT_SECRET ??= 'test-secret-0123456789abcdef0123456789abcdef';
process.env.AUTH_RATE_LIMIT_MAX = '3';
process.env.AUTH_RATE_LIMIT_WINDOW_MS = '60000';
process.env.OTP_ENCRYPTION_KEY ??=
  '1111111111111111111111111111111111111111111111111111111111111111';
process.env.OTP_HMAC_SECRET ??=
  '2222222222222222222222222222222222222222222222222222222222222222';

/** Integration settings come only from this harness or the spec itself. */
process.env.TELEGRAM_BOT_TOKEN_PROHOOK = '7000000001:TEST-token-for-e2e';
process.env.TELEGRAM_BOT_TOKEN_BUNKER = '';
process.env.MAX_BOT_TOKEN_PROHOOK = '';
process.env.MAX_BOT_TOKEN_BUNKER = '';
process.env.WEBSITE_API_TOKEN_PROHOOK = 'website-test-token-prohook';
process.env.WEBSITE_API_TOKEN_BUNKER = 'website-test-token-bunker';
process.env.DEV_VERIFICATION_CONSOLE = 'true';
process.env.MOYSKLAD_POLL_ENABLED = 'false';
process.env.TEYCA_SYNC_ENABLED = 'false';
const LIVE_INTEGRATION_KEY =
  /^(MOYSKLAD_(TOKEN|WEBHOOK_SECRET|WEBHOOK_URL_BASE)_|MOYSKLAD_WEBHOOK_URL_BASE$|MOYSKLAD_(POLL_TENANTS|POLL_INTERVAL_MS|DISCOUNT_ENABLED)$|TEYCA_(API_KEY|TOKEN_IDENTIFIER)_|TEYCA_SYNC_(TENANT|INTERVAL_MS)$|TELEGRAM_API_URL$)/;
for (const key of Object.keys(process.env)) {
  if (LIVE_INTEGRATION_KEY.test(key)) delete process.env[key];
}

type BlockedRequest = { method: string; url: string };
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const guardState = globalThis as typeof globalThis & {
  __E2E_BLOCKED_OUTBOUND__?: BlockedRequest[];
};
guardState.__E2E_BLOCKED_OUTBOUND__ = [];
const loopbackFetch: typeof fetch = globalThis.fetch;
globalThis.fetch = (async (
  input: string | URL | Request,
  init?: RequestInit,
) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    const method =
      init?.method ?? (input instanceof Request ? input.method : 'GET');
    guardState.__E2E_BLOCKED_OUTBOUND__?.push({ method, url: url.toString() });
    throw new Error(`E2E network guard: refused outbound ${method} ${url}`);
  }
  return loopbackFetch(input, init);
}) as typeof fetch;

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

const client = postgres(process.env.DATABASE_URL, { max: 1 });
try {
  await migrate(drizzle(client), { migrationsFolder: 'drizzle' });
} finally {
  await client.end();
}
