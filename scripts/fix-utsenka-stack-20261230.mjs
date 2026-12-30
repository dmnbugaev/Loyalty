#!/usr/bin/env node
/**
 * Incident 2026-12-30: two markdown («Уценка») promotions covered the same
 * product with overlapping stores, and TARGETED percents stack per position
 * (discount-engine.ts positionPercentDiscount) — the Sprite can was punched
 * at −80% (50% + 30%), one item at Энтузиастов 26 went to −100% (50% + 50%).
 *
 * The percents themselves are per-promotion config created by staff over
 * several days; the stack came from store/target overlap nobody noticed.
 * Decisions confirmed with the owner (2026-12-30): keep the NEWEST promotion
 * per product, drop the product from the older promo's targets, and for a
 * single-product promo narrow its stores instead of deleting the target so
 * non-overlapping stores keep their discount.
 *
 * Changes:
 *   1. 01a28dd5 «Уценка» 50%: remove Sprite (e05d5c7a) from targets — the
 *      −30% promo from 28.12 is the decision for Sprite.
 *   2. 01a28de1 «Уценка» 50%: remove 17f70ed4 and 16f29d3d from targets —
 *      newest promos (28.12 50% ALL stores, 21.12 30%) supersede them.
 *   3. 01a2a4bf «Уценка 30%»: drop store «ул. 2-я Садовая, 99» — the newest
 *      30% promo (01a2c1d6 from 29.12) covers it; Тульская/Тельмана keep
 *      their discount with no stack (60% → 30% only at Садовая 99).
 *
 * Only removals: every touched rule previously discounted MORE positions or
 * MORE stores, never fewer — no customer-visible discount can grow. Versions
 * bump so ledger rule snapshots keep telling the truth; every change is
 * audited with exact before/after.
 *
 * Dry-run by default; pass --apply to write.
 *
 * Usage (on the server): node --env-file=.env scripts/fix-utsenka-stack-20261230.mjs [--apply]
 */
import postgres from 'postgres';

const apply = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

const EDITS = [
  {
    promoPrefix: '01a28dd5',
    removeTargets: ['e05d5c7a-872e-11f1-0a80-0fac00068bb6'],
    reason: 'Sprite: keep the −30% promo from 28.12',
  },
  {
    promoPrefix: '01a28de1',
    removeTargets: [
      '17f70ed4-453c-11f1-0a80-0b9c00222c9a',
      '16f29d3d-453c-11f1-0a80-0b9c00222b87',
    ],
    reason: 'both covered by newest promos (28.12 50% ALL, 21.12 30%)',
  },
];

const REMOVE_STORE_TITLE = 'ул. 2-я Садовая, 99';
const STORE_ONLY_PROMO_PREFIX = '01a2a4bf';
async function resolveId(prefix) {
  const [row] = await sql`
    select id, title, status, version, tenant_id from promotions
    where id::text like ${prefix + '%'} and status = 'active'`;
  if (!row) throw new Error(`promotion ${prefix} not found or not active`);
  return row;
}

const storeRow = await sql`
  select id, name from stores where name = ${REMOVE_STORE_TITLE} limit 1`;
if (storeRow.length !== 1) {
  throw new Error(`store "${REMOVE_STORE_TITLE}" not found`);
}
const removeStoreId = storeRow[0].id;

const touched = [];
for (const edit of EDITS) {
  const promo = await resolveId(edit.promoPrefix);
  const [rule] = await sql`
    select id, parameters from promotion_rules
    where promotion_id = ${promo.id} and rule_type = 'discount_percent'
    limit 1`;
  const targets = rule.parameters?.targetExternalIds;
  if (!Array.isArray(targets)) {
    throw new Error(`${promo.id}: rule has no targetExternalIds`);
  }
  const before = [...targets];
  const after = targets.filter((t) => !edit.removeTargets.includes(t));
  if (after.length === 0) {
    throw new Error(`${promo.id}: removal would empty targetExternalIds`);
  }
  if (JSON.stringify(before) === JSON.stringify(after)) {
    console.log(`[${promo.title}] ${promo.id}: nothing to remove, SKIP`);
    continue;
  }
  touched.push({ promo, rule, before, after, edit });
  console.log(
    `[${promo.title}] ${promo.id.slice(0, 8)} v${promo.version}: remove ${edit.removeTargets.length} target(s) (${after.length} remain) — ${edit.reason}`,
  );
}

{
  const promo = await resolveId(STORE_ONLY_PROMO_PREFIX);
  const rows = await sql`
    select count(*) as n from promotion_stores
    where promotion_id = ${promo.id} and store_id = ${removeStoreId}`;
  if (rows[0].n > 0) {
    touched.push({ promo, store: REMOVE_STORE_TITLE });
    console.log(
      `[${promo.title}] ${promo.id.slice(0, 8)} v${promo.version}: remove store "${REMOVE_STORE_TITLE}" (newest 30% promo covers it)`,
    );
  } else {
    console.log(`[${promo.title}] ${promo.id}: store already absent, SKIP`);
  }
}

if (!apply) {
  console.log(`dry-run: ${touched.length} change(s) — rerun with --apply to write`);
  await sql.end();
  process.exit(0);
}

for (const t of touched) {
  await sql.begin(async (tx) => {
    if (t.rule) {
      const after = {
        ...t.rule.parameters,
        targetExternalIds: t.after,
      };
      await tx`
        update promotion_rules
        set parameters = ${sql.json(after)}
        where id = ${t.rule.id}`;
      await tx`
        update promotions
        set version = version + 1, updated_at = now()
        where id = ${t.promo.id}`;
      await tx`
        insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details, event_key)
        values (
          ${t.promo.tenant_id},
          'system',
          'promotion.updated',
          'promotion',
          ${t.promo.id},
          ${sql.json({
            fixUtsenkaStack: true,
            reason: t.edit.reason,
            before: t.before,
            after: t.after,
          })},
          ${`promotion.utsenka-stack-fix:${t.rule.id}`}
        )`;
    } else {
      await tx`
        delete from promotion_stores
        where promotion_id = ${t.promo.id} and store_id = ${removeStoreId}`;
      await tx`
        insert into audit_logs (tenant_id, actor_type, action, entity_type, entity_id, details, event_key)
        values (
          (select tenant_id from promotions where id = ${t.promo.id}),
          'system',
          'promotion.updated',
          'promotion',
          ${t.promo.id},
          ${sql.json({
            fixUtsenkaStack: true,
            reason: 'store removed: newest 30% promo covers it (fix 2026-12-30)',
            removedStore: t.store,
          })},
          ${`promotion.utsenka-stack-fix:store:${t.promo.id}`}
        )`;
    }
  });
  console.log(`  -> applied for ${t.promo.id.slice(0, 8)}`);
}

// Post-check: no active targeted-percent rule pair may share a product with
// overlapping stores any more.
const left = await sql`
  select p.id, p.title, t.slug, pr.parameters->'targetExternalIds' as targets
  from promotions p
  join tenants t on t.id = p.tenant_id
  join promotion_rules pr on pr.promotion_id = p.id
  where pr.rule_type = 'discount_percent' and p.status = 'active'
    and jsonb_typeof(pr.parameters->'targetExternalIds') = 'array'`;
const conflicts = [];
for (let i = 0; i < left.length; i++) {
  for (let j = i + 1; j < left.length; j++) {
    if (left[i].id === left[j].id || left[i].slug !== left[j].slug) continue;
    const shared = left[i].targets.filter((x) => left[j].targets.includes(x));
    if (shared.length === 0) continue;
    const a = await sql`
      select store_id from promotion_stores where promotion_id = ${left[i].id}`;
    const b = await sql`
      select store_id from promotion_stores where promotion_id = ${left[j].id}`;
    const aAll = a.length === 0;
    const bAll = b.length === 0;
    const aSet = new Set(a.map((r) => r.store_id));
    const overlap =
      (aAll || bAll) ||
      b.some((r) => aSet.has(r.store_id));
    if (overlap) conflicts.push(`${left[i].title} × ${left[j].title} [${left[i].slug}] share ${shared.length} product(s)`);
  }
}
console.log(conflicts.length ? `REMAINING CONFLICTS:\n${conflicts.join('\n')}` : 'post-check: no target overlaps with store overlap remain');
await sql.end();
