#!/usr/bin/env node
/**
 * Scopes receipt-wide discount percents to the promotion's own condition
 * products. The 18.12 bulk-created «Уценка» promotions carry a naked
 * discount_percent (no targetExternalIds) with a products condition — as a
 * rule that means the WHOLE receipt gets −50% whenever one markdown item is
 * in it, and two of them stack to −100% (stack mode "all"). The evident
 * intent of a markdown promotion is a discount on the markdown items, so the
 * rule gets targetExternalIds = conditions.products.externalIds.
 *
 * Narrowing only: every touched rule previously applied to MORE positions,
 * never fewer — no customer-visible discount can shrink. Versions bump so
 * rule snapshots in the ledger keep telling the truth. Every change is
 * audited with the exact before/after parameters.
 *
 * Dry-run by default; pass --apply to write.
 *
 * Usage (on the server): node --env-file=.env scripts/fix-promo-receipt-wide-percent.mjs [--apply]
 */
import postgres from 'postgres';

const apply = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

const candidates = await sql`
  select t.id as tenant_id, t.slug, p.id, p.title, p.status, p.version,
         pr.id as rule_id, pr.parameters,
         p.conditions
  from promotions p
  join tenants t on t.id = p.tenant_id
  join promotion_rules pr on pr.promotion_id = p.id
  where pr.rule_type = 'discount_percent'
    and p.status in ('active', 'scheduled')
    and (pr.parameters->>'targetExternalIds') is null
    and jsonb_typeof(p.conditions->'products'->'externalIds') = 'array'
    and jsonb_array_length(p.conditions->'products'->'externalIds') > 0
  order by t.slug, p.title`;

console.log(`candidates: ${candidates.length}${apply ? '' : ' (dry-run)'}`);
for (const row of candidates) {
  const targets = row.conditions.products.externalIds.filter(
    (id) => typeof id === 'string' && id.length > 0,
  );
  if (targets.length === 0) {
    console.log(`[${row.slug}] ${row.title}: SKIP (empty condition ids)`);
    continue;
  }
  console.log(
    `[${row.slug}] ${row.title} (${row.status}, v${row.version}) rule ${row.rule_id.slice(0, 8)}: percent ${row.parameters.percent}, scoping to ${targets.length} product(s)`,
  );
  if (!apply) continue;

  const before = row.parameters;
  const after = { ...row.parameters, targetExternalIds: targets };
  await sql.begin(async (tx) => {
    await tx`
      update promotion_rules
      set parameters = ${sql.json(after)}
      where id = ${row.rule_id}`;
    await tx`
      update promotions
      set version = version + 1, updated_at = now()
      where id = ${row.id}`;
    await tx`
      insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details, event_key)
      values (
        ${row.tenant_id},
        'system',
        'promotion.updated',
        'promotion',
        ${row.id},
        ${sql.json({
          autoScopeReceiptWidePercent: true,
          reason: 'receipt-wide percent scoped to condition products (fix 2026-12-20)',
          before,
          after,
        })},
        ${`promotion.autoscope:${row.rule_id}`}
      )`;
  });
  console.log(`  -> applied`);
}

if (!apply) {
  console.log('dry-run only — rerun with --apply to write');
}

// Overlapping targets across active percent-kind promotions double-discount
// (position percent is additive): two 50% promotions on one product = −100%.
const overlaps = await sql`
  select t.slug, pr.parameters->'targetExternalIds' as targets, count(*) as n
  from promotions p
  join tenants t on t.id = p.tenant_id
  join promotion_rules pr on pr.promotion_id = p.id
  where pr.rule_type = 'discount_percent'
    and p.status = 'active'
    and jsonb_typeof(pr.parameters->'targetExternalIds') = 'array'
  group by t.slug, targets
  having count(*) > 1`;
for (const row of overlaps) {
  console.log(
    `OVERLAP [${row.slug}] product(s) ${JSON.stringify(row.targets)} targeted by ${row.n} active promotions — the percents stack, review in the admin`,
  );
}
await sql.end();
