#!/usr/bin/env node
/**
 * Seeds moysklad_retail_stores (POS retailstore UUID → our store) for the
 * given tenant slugs by walking MoySklad retailstores with the local token.
 *
 * Why: resolveStore consults this map BEFORE the MoySklad API fallback, so
 * registers keep working while the MoySklad API is blocked for the server
 * (2026-12-27, error 1061). Run locally (where the token is not blocked)
 * against the prod DB over the SSH tunnel:
 *   ssh -f -N -L 15432:127.0.0.1:5432 vapeserver
 *   SEED_DATABASE_URL=... node --env-file=.env scripts/seed-retailstore-map.mjs prohook
 */
import postgres from "postgres";

const slugs = process.argv.slice(2).filter(Boolean);
if (slugs.length === 0) {
  console.error("usage: node scripts/seed-retailstore-map.mjs <slug> [slug...]");
  process.exit(1);
}
const url = process.env.SEED_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("SEED_DATABASE_URL or DATABASE_URL is required");
  process.exit(1);
}
const sql = postgres(url, { max: 1 });
const MS = "https://api.moysklad.ru/api/remap/1.2";
const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * SEED_MANUAL_PAIRS — seed without the MoySklad API (while it is blocked):
 * "retailstoreUuid=storeName" entries separated by commas; the store is
 * matched by name substring within the tenant.
 *   SEED_MANUAL_PAIRS="c07e...=Энтузиастов 54" node scripts/seed-retailstore-map.mjs prohook
 */
async function seedManual(slug, tenant) {
  const pairs = (process.env.SEED_MANUAL_PAIRS ?? "")
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean);
  for (const pair of pairs) {
    const [retailStoreMsId, storeName] = pair.split("=");
    const [store] = await sql`
      select id, name from stores
      where tenant_id = ${tenant.id} and name ilike ${`%${storeName}%`}
      limit 1`;
    if (!store) {
      console.log(`${slug}: точка «${storeName}» не найдена`);
      continue;
    }
    await sql`
      insert into moysklad_retail_stores (tenant_id, retail_store_ms_id, store_id)
      values (${tenant.id}, ${retailStoreMsId}, ${store.id})
      on conflict (tenant_id, retail_store_ms_id)
      do update set store_id = excluded.store_id, updated_at = now()`;
    seeded += 1;
    console.log(`${slug}: ${storeName} → ${store.name} (ручная пара)`);
  }
}

let seeded = 0;
let unmatched = [];
for (const slug of slugs) {
  const key = `MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`;
  const token = process.env[key];
  if (!token) {
    console.log(`${slug}: ${key} отсутствует — пропуск`);
    continue;
  }
  const [tenant] = await sql`
    select id from tenants where slug = ${slug} limit 1`;
  if (!tenant) {
    console.log(`${slug}: тенант не найден в БД`);
    continue;
  }
  if (process.env.SEED_MANUAL_PAIRS) {
    await seedManual(slug, tenant);
    continue;
  }
  const response = await fetch(`${MS}/entity/retailstore?limit=100`, {
    headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" },
  });
  if (!response.ok) {
    console.log(`${slug}: МойСклад ${response.status} — retailstore список недоступен`);
    continue;
  }
  const rows = (await response.json()).rows ?? [];
  for (const row of rows) {
    const warehouseId = row.store?.meta?.href?.match(uuidRe)?.[0];
    if (!warehouseId) {
      unmatched.push(`${row.name} (${row.id}): нет склада`);
      continue;
    }
    const [store] = await sql`
      select id, name from stores
      where tenant_id = ${tenant.id} and external_id = ${warehouseId}
      limit 1`;
    if (!store) {
      unmatched.push(`${row.name} (${row.id}): склад ${warehouseId} не в stores`);
      continue;
    }
    await sql`
      insert into moysklad_retail_stores (tenant_id, retail_store_ms_id, store_id)
      values (${tenant.id}, ${row.id}, ${store.id})
      on conflict (tenant_id, retail_store_ms_id)
      do update set store_id = excluded.store_id, updated_at = now()`;
    seeded += 1;
    console.log(`${slug}: ${row.name} → ${store.name}`);
  }
}
console.log(`\nИТОГО: засеяно ${seeded}, не сопоставлено ${unmatched.length}`);
for (const line of unmatched) console.log(`  ! ${line}`);
await sql.end();
