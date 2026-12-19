#!/usr/bin/env node
/**
 * Archives duplicate active percent promotions that target the SAME product
 * with the SAME percent: their percents are additive (position percent
 * stacks), so two 50% promotions on one product give the item away free.
 * Keeps the earliest promotion (priority, then createdAt), archives the
 * rest. Audited per archived promotion.
 *
 * Dry-run by default; pass --apply to write.
 *
 * Usage (on the server): node --env-file=.env scripts/fix-promo-duplicate-targets.mjs [--apply]
 */
import postgres from 'postgres';

const apply = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

// Active percent-kind rules with explicit targets, one row per (rule, target).
const rows = await sql`
  select t.slug, p.id, p.title, p.priority, p.created_at,
         pr.id as rule_id, pr.parameters->>'percent' as percent,
         jsonb_array_elements_text(pr.parameters->'targetExternalIds') as target
  from promotions p
  join tenants t on t.id = p.tenant_id
  join promotion_rules pr on pr.promotion_id = p.id
  where pr.rule_type = 'discount_percent'
    and p.status = 'active'
    and jsonb_typeof(pr.parameters->'targetExternalIds') = 'array'`;

// Group by (tenant, target, percent) → the promotions competing for one product.
const groups = new Map();
for (const row of rows) {
  const key = `${row.slug}|${row.target}|${row.percent}`;
  const list = groups.get(key) ?? [];
  list.push(row);
  groups.set(key, list);
}

let archived = 0;
for (const [key, list] of groups) {
  if (list.length < 2) continue;
  const [, target, percent] = key.split('|');
  const ordered = [...list].sort(
    (a, b) => a.priority - b.priority || a.created_at - b.created_at,
  );
  const keep = ordered[0];
  const drop = ordered.slice(1);
  console.log(
    `[${keep.slug}] product ${target.slice(0, 8)}… at −${percent}%: keeping "${keep.title}" (${keep.created_at.toISOString().slice(0, 16)}), archiving ${drop.length} duplicate(s): ${drop.map((d) => `"${d.title}" ${d.created_at.toISOString().slice(0, 16)}`).join(', ')}`,
  );
  if (!apply) continue;
  for (const d of drop) {
    await sql.begin(async (tx) => {
      await tx`
        update promotions set status = 'archived', updated_at = now()
        where id = ${d.id}`;
      await tx`
        insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details, event_key)
        values (
          ${d.slug === 'prohook' ? (await tx`select id from tenants where slug = 'prohook'`).id : (await tx`select id from tenants where slug = 'bunker'`).id},
          'system',
          'promotion.status_changed',
          'promotion',
          ${d.id},
          ${sql.json({
            to: 'archived',
            reason: 'duplicate target product with the same percent (percent would stack to double discount), fix 2026-12-20',
            keptPromotionId: keep.id,
          })},
          ${`promotion.dedup:${d.rule_id}`}
        )`;
    });
    archived += 1;
  }
}

console.log(apply ? `archived ${archived}` : 'dry-run only — rerun with --apply to write');
await sql.end();
