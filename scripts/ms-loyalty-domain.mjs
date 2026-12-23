#!/usr/bin/env node
/**
 * Re-points the MoySklad bonus integration to a new public base URL — the
 * temporary move of ProHook to https://loyalty.dmbugaev.ru (23.12.2026);
 * reversible by running the script again with the old base. Only public
 * URLs change: the database, promotions and accounts stay untouched.
 *
 * What it does for every Activated install (or the one given by --tenant):
 *   1. vendor apps API: PUT /apps/{appId}/{accountId}/loyalty — the URL the
 *      МойСклад касса calls (recalc / verify / …);
 *   2. system_settings snapshot msapp.install.<accountId>.loyaltyUrl;
 *   3. MoySklad webhooks registered under /v1/webhooks/moysklad/<secret>:
 *      PUT url, and delete+recreate if the API refuses an in-place update.
 *
 * Run the new base only AFTER its HTTPS endpoint answers /health — the
 * касса starts calling the new URL as soon as it syncs its settings.
 *
 * Dry-run by default; pass --apply to perform the changes.
 *
 * Usage: (from /var/www/Loyalty with `set -a; . ./.env; set +a`)
 *   node scripts/ms-loyalty-domain.mjs https://loyalty.dmbugaev.ru
 *   node scripts/ms-loyalty-domain.mjs https://loyalty.dmbugaev.ru --apply
 */
import { createHmac, randomUUID } from 'node:crypto';
import postgres from 'postgres';

const APPS_API_BASE = 'https://apps-api.moysklad.ru/api/vendor/1.0';
const MS_API_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const WEBHOOK_PATH_PREFIX = '/v1/webhooks/moysklad/';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const tenantIdx = args.indexOf('--tenant');
const tenantFilter = tenantIdx >= 0 ? args[tenantIdx + 1] : null;
const newBase = args.find((arg) => !arg.startsWith('--'));

if (!newBase) {
  console.error('Usage: node scripts/ms-loyalty-domain.mjs <newBase> [--tenant slug] [--apply]');
  process.exit(1);
}
const base = new URL(newBase);
if (base.protocol !== 'https:' || base.pathname !== '/') {
  console.error('newBase must be a bare https origin, e.g. https://loyalty.dmbugaev.ru');
  process.exit(1);
}

const appId = process.env.MS_VENDOR_APP_ID;
const appUid = process.env.MS_VENDOR_APP_UID;
const secret = process.env.MS_VENDOR_APP_SECRET;
const databaseUrl = process.env.DATABASE_URL;
if (!appId || !appUid || !secret || !databaseUrl) {
  console.error('MS_VENDOR_APP_ID / MS_VENDOR_APP_UID / MS_VENDOR_APP_SECRET / DATABASE_URL must be set');
  process.exit(1);
}

function signAppJwt() {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ sub: appUid, iat, exp: iat + 300, jti: randomUUID() }),
  ).toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

async function appsApi(method, path, body) {
  const response = await fetch(`${APPS_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${signAppJwt()}`,
      'Content-Type': 'application/json',
      'Accept-Encoding': 'gzip',
    },
    body: JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, body: (await response.text()).slice(0, 300) };
}

async function msApi(token, method, path, body) {
  const response = await fetch(`${MS_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept-Encoding': 'gzip',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: response.ok, status: response.status, body: await response.text() };
}

/** Short single-line excerpt of an API response body for error messages. */
function excerpt(text) {
  return text.slice(0, 300).replace(/\s+/g, ' ');
}

const sql = postgres(databaseUrl, { max: 1 });
const failed = [];
try {
  const installs = await sql`
    select key, value from system_settings where key like 'msapp.install.%'`;
  const targets = installs
    .map((row) => row.value)
    .filter((value) => value.status === 'Activated' && value.tenantSlug)
    .filter((value) => !tenantFilter || value.tenantSlug === tenantFilter);
  if (targets.length === 0) {
    console.log('No Activated installs match; nothing to do.');
    process.exit(0);
  }

  for (const install of targets) {
    const { accountId, tenantSlug } = install;
    const slugKey = tenantSlug.toUpperCase().replace(/-/g, '_');
    const loyaltyKey = process.env[`LOYALTY_API_KEY_${slugKey}`];
    const msToken = process.env[`MOYSKLAD_TOKEN_${slugKey}`];
    if (!loyaltyKey || !msToken) {
      failed.push(`${tenantSlug}: LOYALTY_API_KEY_${slugKey} / MOYSKLAD_TOKEN_${slugKey} absent`);
      continue;
    }

    console.log(`=== ${tenantSlug} (account ${accountId}, "${install.accountName}") ===`);

    // 1. The loyalty endpoint the МойСклад касса calls.
    const loyaltyUrl = `${base.origin}/v1/ms-loyalty/${tenantSlug}`;
    const oldLoyalty = install.loyaltyUrl ?? '(none)';
    console.log(`loyalty url: ${oldLoyalty}  ->  ${loyaltyUrl}`);
    if (apply) {
      const result = await appsApi('PUT', `/apps/${appId}/${accountId}/loyalty`, {
        url: loyaltyUrl,
        token: loyaltyKey,
        externalSearch: true,
      });
      console.log(`  apps-api PUT /loyalty: ${result.status} ${result.ok ? 'OK' : `FAILED ${excerpt(result.body)}`}`);
      if (!result.ok) failed.push(`${tenantSlug}: loyalty PUT ${result.status}`);
    }

    // 2. The local install snapshot.
    console.log(`snapshot msapp.install.${accountId}.loyaltyUrl ${apply ? 'update' : '(would update)'}`);
    if (apply) {
      await sql`
        update system_settings
        set value = jsonb_set(value, '{loyaltyUrl}', to_jsonb(${loyaltyUrl}::text)),
            updated_at = now()
        where key = ${`msapp.install.${accountId}`}`;
    }

    // 3. Webhooks pointing at our public host.
    const list = await msApi(msToken, 'GET', '/entity/webhook?limit=1000');
    if (!list.ok) {
      failed.push(`${tenantSlug}: webhook list HTTP ${list.status} ${excerpt(list.body)}`);
      continue;
    }
    const rows = JSON.parse(list.body).rows ?? [];
    for (const row of rows) {
      const old = new URL(row.url);
      if (!old.pathname.startsWith(WEBHOOK_PATH_PREFIX)) continue;
      const newUrl = `${base.origin}${old.pathname}`;
      if (newUrl === row.url) continue;
      console.log(`webhook ${row.entityType}/${row.action}: ${old.origin}${old.pathname}`);
      if (!apply) continue;
      const update = await msApi(msToken, 'PUT', `/entity/webhook/${row.id}`, { url: newUrl });
      if (update.ok) {
        console.log('  PUT url: OK');
        continue;
      }
      // Some API versions refuse an in-place url change: recreate instead.
      await msApi(msToken, 'DELETE', `/entity/webhook/${row.id}`);
      const created = await msApi(msToken, 'POST', '/entity/webhook', {
        url: newUrl,
        action: row.action,
        entityType: row.entityType,
      });
      console.log(`  recreate: ${created.status} ${created.ok ? 'OK' : `FAILED ${excerpt(created.body)}`}`);
      if (!created.ok) failed.push(`${tenantSlug}: webhook ${row.entityType}/${row.action} recreate ${created.status} ${excerpt(created.body)}`);
    }
  }
  if (failed.length > 0) {
    console.error('\nFAILURES:');
    for (const message of failed) console.error(`- ${message}`);
    process.exit(1);
  }
  console.log(apply ? '\nDone.' : '\nDry run only — pass --apply to perform the changes.');
} finally {
  await sql.end();
}
