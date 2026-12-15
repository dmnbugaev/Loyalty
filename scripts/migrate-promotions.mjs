#!/usr/bin/env node
/**
 * Migrates promotions from an external source (Teyka cabinet export /
 * manually prepared list) into Loya promotions.
 *
 * The Teyca JSON API (api.teyca.ru/v1) exposes no promotions endpoint
 * (verified 2026-12-15: /promotions, /promos, /stocks, /discounts, /actions,
 * /campaigns, /shares all 404), so the source of truth is a JSON file
 * prepared from the Teyka cabinet (or from any other agreement with
 * marketing). MoySklad holds no customer campaigns either — only manual
 * cashier discounts and the legacy bonus program that Loya replaces.
 *
 * Source format (array):
 * [
 *   {
 *     "tenant": "prohook" | "bunker",        // required
 *     "title": "Двойные баллы в четверг",    // required, 2-140 chars; unique per tenant
 *     "description": "...",                  // optional, up to 2000 chars
 *     "kind": "accrual" | "discount",        // required
 *     "percent": 10,                         // required int; accrual 0-100, discount 1-100
 *     "startsAt": "2026-12-16",              // optional date or ISO; null/omitted = unbounded
 *     "endsAt": "2026-12-31",                // optional; must be after startsAt
 *     "stores": ["Курский"],                 // optional store names; empty = all stores of the network
 *     "status": "draft",                     // draft | scheduled | active (default draft)
 *     "priority": 100,                       // optional, 1-1000 (lower = higher priority)
 *     "combinationMode": "none"              // none | all | selected (default none)
 *   }
 * ]
 *
 * Behaviour:
 *   - dry-run by default: prints the plan, writes nothing;
 *   - `--apply` performs the inserts;
 *   - idempotent: a promotion whose (tenant, title) already exists is
 *     reported and skipped (re-run safe);
 *   - created rows are plain DB inserts (no audit events); activating a
 *     draft through the admin UI is the audited path (PROMOTIONS.md).
 *
 * Usage: node scripts/migrate-promotions.mjs <source.json> [--apply]
 */
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const fileArg = args.find((a) => !a.startsWith('--'));

if (!fileArg) {
  console.error('Usage: node scripts/migrate-promotions.mjs <source.json> [--apply]');
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const source = JSON.parse(await readFile(fileArg, 'utf8'));
if (!Array.isArray(source)) {
  console.error('Source file must be a JSON array of promotions');
  process.exit(1);
}

const VALID_STATUSES = ['draft', 'scheduled', 'active'];
const VALID_MODES = ['none', 'all', 'selected'];

function parseInstant(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`некорректная дата: ${JSON.stringify(value)}`);
  }
  return date;
}

// ---- validation pass --------------------------------------------------
const plan = [];
const errors = [];
for (const [index, raw] of source.entries()) {
  const label = `#${index + 1} ${JSON.stringify(raw?.title ?? raw)}`;
  try {
    if (!['prohook', 'bunker'].includes(raw?.tenant)) {
      throw new Error(`tenant must be "prohook" or "bunker"`);
    }
    if (typeof raw.title !== 'string' || raw.title.trim().length < 2 || raw.title.length > 140) {
      throw new Error('title must be a string of 2-140 chars');
    }
    if (!['accrual', 'discount'].includes(raw.kind)) {
      throw new Error(`kind must be "accrual" or "discount"`);
    }
    const percent = raw.percent;
    if (!Number.isInteger(percent)) throw new Error('percent must be an integer');
    if (raw.kind === 'accrual' && (percent < 0 || percent > 100)) {
      throw new Error('accrual percent must be 0-100');
    }
    if (raw.kind === 'discount' && (percent < 1 || percent > 100)) {
      throw new Error('discount percent must be 1-100');
    }
    const startsAt = parseInstant(raw.startsAt);
    const endsAt = parseInstant(raw.endsAt);
    if (startsAt && endsAt && endsAt <= startsAt) {
      throw new Error('endsAt must be after startsAt');
    }
    const status = raw.status ?? 'draft';
    if (!VALID_STATUSES.includes(status)) {
      throw new Error(`status must be one of ${VALID_STATUSES.join(', ')}`);
    }
    if (status === 'scheduled' && !startsAt) {
      throw new Error('scheduled promotions require startsAt');
    }
    const combinationMode = raw.combinationMode ?? 'none';
    if (!VALID_MODES.includes(combinationMode)) {
      throw new Error(`combinationMode must be one of ${VALID_MODES.join(', ')}`);
    }
    const priority = raw.priority ?? 100;
    if (!Number.isInteger(priority) || priority < 1 || priority > 1000) {
      throw new Error('priority must be an integer 1-1000');
    }
    const stores = Array.isArray(raw.stores) ? raw.stores : [];
    if (stores.some((s) => typeof s !== 'string' || !s.trim())) {
      throw new Error('stores must be an array of non-empty store names');
    }
    plan.push({
      tenant: raw.tenant,
      title: raw.title.trim(),
      description: typeof raw.description === 'string' ? raw.description.slice(0, 2000) : null,
      kind: raw.kind,
      percent,
      startsAt,
      endsAt,
      status,
      combinationMode,
      priority,
      stores,
    });
  } catch (error) {
    errors.push(`${label}: ${error.message}`);
  }
}

// duplicate titles inside the source itself
const seen = new Map();
for (const p of plan) {
  const key = `${p.tenant}:${p.title}`;
  if (seen.has(key)) errors.push(`duplicate in source: ${key} (${seen.get(key)} and later)`);
  seen.set(key, p.title);
}

if (errors.length > 0) {
  console.error('Source validation failed:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

// ---- database pass ----------------------------------------------------
const sql = postgres(url, { max: 1 });
try {
  const tenants = await sql`select id, slug from tenants`;
  const tenantBySlug = new Map(tenants.map((t) => [t.slug, t.id]));
  const stores = await sql`
    select s.id, s.name, t.slug as tenant from stores s join tenants t on t.id = s.tenant_id`;
  const storeByName = new Map(
    stores.map((s) => [`${s.tenant}:${s.name.trim().toLowerCase()}`, s.id]),
  );
  const existing = await sql`select tenant_id, title from promotions`;
  const existingKeys = new Set(existing.map((p) => `${p.tenant_id}:${p.title}`));

  let created = 0;
  let skipped = 0;
  for (const p of plan) {
    const tenantId = tenantBySlug.get(p.tenant);
    const key = `${tenantId}:${p.title}`;
    if (existingKeys.has(key)) {
      console.log(`SKIP (exists): [${p.tenant}] ${p.title}`);
      skipped += 1;
      continue;
    }

    const storeIds = [];
    for (const name of p.stores) {
      const storeId = storeByName.get(`${p.tenant}:${name.trim().toLowerCase()}`);
      if (!storeId) throw new Error(`store "${name}" not found in tenant ${p.tenant}`);
      storeIds.push(storeId);
    }

    const ruleType = p.kind === 'accrual' ? 'accrual_percent' : 'discount_percent';
    const parameters = { percent: p.percent, rounding: 'round' };

    console.log(
      `${apply ? 'CREATE' : 'WOULD CREATE'}: [${p.tenant}] ${p.title} ` +
        `(${ruleType} ${p.percent}%, status ${p.status}` +
        `${p.startsAt ? `, ${p.startsAt.toISOString().slice(0, 10)}` : ''}` +
        `${p.endsAt ? ` → ${p.endsAt.toISOString().slice(0, 10)}` : ''}` +
        `${storeIds.length ? `, stores: ${p.stores.join(', ')}` : ', all stores'})`,
    );

    if (apply) {
      await sql.begin(async (tx) => {
        const [promotion] = await tx`
          insert into promotions
            (tenant_id, title, description, status, starts_at, ends_at, timezone,
             priority, combination_mode, limits, audience)
          values
            (${tenantId}, ${p.title}, ${p.description}, ${p.status},
             ${p.startsAt}, ${p.endsAt}, 'Europe/Moscow',
             ${p.priority}, ${p.combinationMode}, '{}'::jsonb, '{}'::jsonb)
          returning id`;
        await tx`
          insert into promotion_rules (promotion_id, rule_type, parameters)
          values (${promotion.id}, ${ruleType}, ${tx.json(parameters)})`;
        for (const storeId of storeIds) {
          await tx`
            insert into promotion_stores (promotion_id, store_id)
            values (${promotion.id}, ${storeId})
            on conflict do nothing`;
        }
      });
      existingKeys.add(key);
    }
    created += 1;
  }

  console.log(
    `${apply ? 'Done' : 'Dry run (no writes; pass --apply to execute)'}: ` +
      `${created} to create, ${skipped} skipped as existing.`,
  );
} finally {
  await sql.end();
}
