#!/usr/bin/env node
/**
 * Seeds the Bunker points that were migrated into the MoySklad ProHook
 * account on 2026-12-31 (19 retailstores + warehouses created by
 * admin@prohook between 09:10 and 09:35 MSK). On 2027-01-01 the registers
 * ("Оператор Б." / operatorbynker@prohook) switched to these points, the
 * old MoySklad Bunker account went quiet, and every POS loyalty call for
 * them failed with «Точка продаж не найдена в программе лояльности» —
 * resolveStore() had no stores rows for the new warehouses.
 *
 * For each retailstore in the ProHook account whose warehouse is unknown:
 *   1. creates a prohook-tenant store (external_id = the new warehouse uuid,
 *      name = the MoySklad retailstore name, address/city copied from the
 *      matching Bunker-tenant store, status = active);
 *   2. writes the moysklad_retail_stores map (retailstore uuid → store).
 *
 * Idempotent: existing stores/map rows are left as they are. The tenant
 * mapping follows the architecture: tenant = the MoySklad account the point
 * sells in, so receipts at these points accrue in the prohook program.
 *
 * Usage: DATABASE_URL=... MOYSKLAD_TOKEN_PROHOOK=... node scripts/seed-prohook-bunker-stores-20270101.mjs [--dry-run]
 */
import postgres from "postgres";

const dryRun = process.argv.includes("--dry-run");

const url = process.env.DATABASE_URL;
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!url || !token) {
  console.error("DATABASE_URL and MOYSKLAD_TOKEN_PROHOOK are required");
  process.exit(1);
}

/** Retailstore name in the ProHook MoySklad account → bunker store name in our DB. */
const NAME_PAIRS = [
  ["Семенова 9", "Семёнова, 9"],
  ["Рахова 64/70а", "Рахова, 64/70а"],
  ["Доставка Б.", "СКЛАД ДОСТАВКА"],
  ["Ипподромная 9", "Ипподромная, 9"],
  ["Колхозная пл.1а", "Колхозная площадь, 1А"],
  ["Чапаева 60/64", "Чапаева, 60/64"],
  ["Вавилова 9", "Вавилова, 9"],
  ["Горького 30", "Горького, 30"],
  ["2 Садовая 4", "2-я Садовая, 4"],
  ["Техническая 5", "Техническая, 5"],
  ["Вольская 21/27", "Вольская, 21/27"],
  ["Фридриха 4", "Фридриха Энгельса, 4"],
  ["Танкистов 64", "Танкистов, 64"],
  ["Огородная 149", "Огородная, 149"],
  ["Шевченко 30", "Шевченко, 30"],
  ["СитиМолл", "Сити Молл"],
  ["Тархова 27", "Тархова, 27"],
  ["Вольская 44", "Вольская, 44"],
  ["Славянская пл. 2", "Славянская площадь, 2"],
];

const db = postgres(url, { max: 1 });

const tenants = await db`SELECT id, slug FROM tenants WHERE slug = 'prohook'`;
const prohook = tenants[0];
if (!prohook) throw new Error("prohook tenant not found");

const stores = await db`
  SELECT id, name, address, city, external_id, status
  FROM stores WHERE tenant_id = ${prohook.id}`;
const byExternal = new Map(stores.map((s) => [s.external_id, s]));
const prohookByExternal = byExternal;

const bunker = (await db`SELECT id, slug FROM tenants WHERE slug = 'bunker'`)[0];
const bunkerStores = await db`
  SELECT name, address, city FROM stores WHERE tenant_id = ${bunker.id}`;
const bunkerByName = new Map(bunkerStores.map((s) => [s.name, s]));

const res = await fetch(
  "https://api.moysklad.ru/api/remap/1.2/entity/retailstore?limit=1000",
  { headers: { Authorization: `Bearer ${token}` } },
);
if (!res.ok) throw new Error(`MoySklad API ${res.status}: ${await res.text()}`);
const retailStores = (await res.json()).rows ?? [];

let created = 0;
let mapped = 0;
for (const rs of retailStores) {
  const warehouseId = (rs.store?.meta?.href?.match(/[0-9a-f-]{36}/i) ?? [""])[0];
  if (!warehouseId) continue;
  if (prohookByExternal.has(warehouseId)) continue;

  const pair = NAME_PAIRS.find(([msName]) => msName === rs.name);
  const source = pair ? bunkerByName.get(pair[1]) : undefined;
  const address = source?.address ?? "";
  const city = source?.city ?? "";
  if (!address || !city) {
    console.error(`SKIP ${rs.name}: no bunker address source for "${pair?.[1] ?? "?"}"`);
    continue;
  }

  console.log(
    `store: ${rs.name} (warehouse ${warehouseId.slice(0, 8)}…) from ${source.name}, ${city}`,
  );
  if (!dryRun) {
    const [row] = await db`
      INSERT INTO stores (tenant_id, external_id, name, address, city, status)
      VALUES (${prohook.id}, ${warehouseId}, ${rs.name}, ${address}, ${city}, 'active')
      ON CONFLICT (tenant_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
      RETURNING id`;
    if (row) created += 1;
  }

  if (!dryRun) {
    const [store] = await db`
      SELECT id FROM stores
      WHERE tenant_id = ${prohook.id} AND external_id = ${warehouseId} LIMIT 1`;
    if (store) {
      await db`
        INSERT INTO moysklad_retail_stores (tenant_id, retail_store_ms_id, store_id)
        VALUES (${prohook.id}, ${rs.id}, ${store.id})
        ON CONFLICT (tenant_id, retail_store_ms_id) DO NOTHING`;
      mapped += 1;
    }
  } else {
    mapped += 1;
  }
}

console.log(dryRun ? "DRY RUN" : "done", `— stores created: ${created}, mapped: ${mapped}`);
await db.end();
