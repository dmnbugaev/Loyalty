#!/usr/bin/env node
/**
 * Lists active/scheduled promotions for both networks with their rules
 * (discount type, targets), store scope, author and creation time — the
 * "who created what" answer for unexplained discounts at the registers.
 *
 * Usage: node --env-file=.env scripts/list-active-promotions.mjs [status=active]
 *   (status arg: active | scheduled | any)
 */
import postgres from "postgres";

const status = process.argv[2] ?? "active";
const sql = postgres(process.env.DATABASE_URL, { max: 1 });

const promos = await sql`
  select p.id, t.slug as tenant, p.title, p.status, p.starts_at, p.ends_at,
         p.combination_mode, p.conditions, p.created_at,
         e.full_name as created_by_name,
         (select count(*) from promotion_stores ps where ps.promotion_id = p.id) as store_count,
         (select string_agg(s.name, ', ' order by s.name) from promotion_stores ps
            join stores s on s.id = ps.store_id where ps.promotion_id = p.id) as store_names
  from promotions p
  join tenants t on t.id = p.tenant_id
  left join employees e on e.id = p.created_by
  where ${status} = 'any' or p.status = ${status}
  order by t.slug, p.created_at desc`;

for (const p of promos) {
  const rules = await sql`
    select rule_type, parameters from promotion_rules where promotion_id = ${p.id}`;
  console.log(`\n[${p.tenant}] ${p.title} — ${p.status}`);
  console.log(`  id=${p.id}`);
  console.log(`  период: ${p.starts_at?.toISOString?.() ?? "?"} .. ${p.ends_at?.toISOString?.() ?? "∞"} | режим ${p.combination_mode}`);
  console.log(`  создал: ${p.created_by_name ?? "—"} | создано: ${p.created_at?.toISOString?.() ?? "?"}`);
  console.log(`  точек: ${p.store_count}${Number(p.store_count) === 0 ? " (ВСЕ точки сети)" : ""}${p.store_names ? `: ${p.store_names.slice(0, 400)}` : ""}`);
  const targets = [];
  for (const r of rules) {
    const params = r.parameters ?? {};
    console.log(`  правило ${r.rule_type}: ${JSON.stringify({ ...params, ...(Array.isArray(params.targetExternalIds) ? { targetExternalIds: `[${params.targetExternalIds.length} шт]` } : {}) }).slice(0, 300)}`);
    if (Array.isArray(params.targetExternalIds)) targets.push(...params.targetExternalIds);
  }
  const conditions = p.conditions ?? {};
  if (Array.isArray(conditions.products?.externalIds)) {
    targets.push(...conditions.products.externalIds);
  }
  if (targets.length > 0) {
    console.log(`  таргеты (${targets.length}):`);
    const products = await sql`
      select external_id, name from moysklad_products
      where external_id = any(${targets.map(String)})`;
    for (const product of products.slice(0, 12)) {
      console.log(`    • ${product.name} (${product.external_id.slice(0, 8)})`);
    }
    if (targets.length > 12) console.log(`    … ещё ${targets.length - 12}`);
  } else if (Object.keys(conditions).length > 0) {
    console.log(`  условия: ${JSON.stringify(conditions).slice(0, 300)}`);
  }
}
console.log(`\nитого: ${promos.length}`);
await sql.end();
