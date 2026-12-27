#!/usr/bin/env node
/**
 * READ-ONLY scan of receipts that went through the MoySklad API block
 * (2026-12-27 11:37–16:22 MSK): classifies each retaildemand in the window
 * by buyer presence and whether the loyalty finalize left its anchor
 * (purchases.external_ref = ms:loyaltyapi:<id>). No writes.
 *
 *   ssh -f -N -L 15432:127.0.0.1:5432 vapeserver
 *   SEED_DATABASE_URL=<server .env DATABASE_URL, port -> 15432> \
 *     node --env-file=.env scripts/scan-blocked-window-2026-12-27.mjs prohook
 */
import postgres from "postgres";

const slug = process.argv[2] ?? "prohook";
const from = process.argv[3] ?? "2026-12-27 11:30:00";
const to = process.argv[4] ?? "2026-12-27 16:40:00";
const url = process.env.SEED_DATABASE_URL ?? process.env.DATABASE_URL;
if (!url) {
  console.error("SEED_DATABASE_URL or DATABASE_URL is required");
  process.exit(1);
}
const token = process.env[`MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`];
const sql = postgres(url, { max: 1 });
const MS = "https://api.moysklad.ru/api/remap/1.2";

const demands = [];
for (let offset = 0; ; offset += 100) {
  const r = await fetch(
    `${MS}/entity/retaildemand?filter=moment>=${from};moment<=${to}` +
      `&limit=100&offset=${offset}&expand=agent`,
    { headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" } },
  );
  if (!r.ok) {
    console.error(`МойСклад ${r.status}:`, (await r.text()).slice(0, 200));
    process.exit(1);
  }
  const rows = (await r.json()).rows ?? [];
  if (rows.length === 0) break;
  demands.push(...rows);
  if (rows.length < 100) break;
}

let withBuyer = 0;
let generic = 0;
const missing = [];
for (const d of demands) {
  const buyerName = d.agent?.name ?? "";
  // «Розничный покупатель» — тоже контрагент МС (href /counterparty/…),
  // поэтому генерик определяется по имени, а не по отсутствию агента.
  const isGeneric = buyerName === "" || buyerName === "Розничный покупатель";
  if (isGeneric) {
    generic += 1;
    continue;
  }
  withBuyer += 1;
  const [anchor] = await sql`
    select p.id, p.amount_minor
    from purchases p
    where p.tenant_id = (select id from tenants where slug = ${slug})
      and p.external_ref = ${`ms:loyaltyapi:${d.id}`}
    limit 1`;
  if (!anchor) {
    missing.push({
      id: d.id,
      name: d.name,
      moment: d.moment,
      sum: d.sum,
      buyer: buyerName,
      agentId: (d.agent?.meta?.href ?? "").match(/[0-9a-f-]{36}/)?.[0] ?? "?",
      store: d.store?.meta?.href?.match(/[0-9a-f-]{36}/)?.[0] ?? "?",
    });
  }
}

console.log(
  `\nОкно ${from} … ${to} (${slug}): чеков ${demands.length}, с покупателем ${withBuyer}, на «Розничного покупателя» ${generic}`,
);
console.log(`С покупателем, но БЕЗ якоря начисления (кандидаты на доначисление): ${missing.length}`);
for (const m of missing) {
  console.log(`  ! ${m.name} | ${m.moment} | ${m.sum / 100} ₽ | покупатель ${m.buyer} | ${m.id}`);
}
await sql.end();
