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
 * Source format (array). Every entry needs tenant + title; the rule is
 * either the legacy flat form { kind, percent } or the full `rule` object
 * (ADR 0023):
 * [
 *   {
 *     "tenant": "prohook" | "bunker",        // required
 *     "title": "Двойные баллы в четверг",    // required, 2-140 chars; unique per tenant
 *     "description": "...",                  // optional, up to 2000 chars
 *     // --- rule: legacy flat form ---
 *     "kind": "accrual" | "discount",        // accrual -> accrual_percent, discount -> discount_percent
 *     "percent": 10,                         // required int with the flat form
 *     // --- rule: full form (ADR 0023) ---
 *     "rule": {
 *       "type": "accrual_percent" | "accrual_fixed" | "discount_percent" | "discount_fixed",
 *       "percent": 10,                       // percent types
 *       "points": 200,                       // accrual_fixed
 *       "expiresAfterDays": 90,              // accrual_fixed, optional
 *       "amountMinor": 5000,                 // discount_fixed (kopecks per position)
 *       "targetProducts": ["Картридж ..."],  // discount_fixed, optional; empty/omitted = all positions
 *     },
 *     // --- receipt conditions (ADR 0023) ---
 *     "conditions": {
 *       "products": ["Испаритель ..."],      // catalog names; exact match after trim
 *       "minQtyPerItem": 2,                  // required with products
 *       "daysOfWeek": [3]                    // ISO 1..7, Monday = 1
 *     },
 *     "limits": { "perMember": { "count": 1, "period": "all_time" } },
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
 *   - `--apply` performs the writes;
 *   - idempotent by (tenant, title): an existing ACTIVE/scheduled promotion
 *     is reported and skipped; an existing DRAFT is UPDATED to match the
 *     source — so the lists from marketing can be completed and re-run;
 *   - product names resolve against moysklad_products (exact, trimmed);
 *     unmatched names abort the run with a report;
 *   - script writes are plain DB inserts/updates (no audit events); activating
 *     a draft through the admin UI is the audited path (PROMOTIONS.md).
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
const RULE_TYPES = ['accrual_percent', 'accrual_fixed', 'discount_percent', 'discount_fixed'];
const LIMIT_PERIODS = ['all_time', 'per_day', 'per_week', 'per_month'];

function parseInstant(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`некорректная дата: ${JSON.stringify(value)}`);
  }
  return date;
}

function parseRule(raw) {
  const rule = raw.rule;
  if (rule === undefined) {
    // Legacy flat form.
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
    return {
      ruleType: raw.kind === 'accrual' ? 'accrual_percent' : 'discount_percent',
      parameters: { percent, rounding: 'round' },
      targetProducts: [],
    };
  }
  if (!RULE_TYPES.includes(rule.type)) {
    throw new Error(`rule.type must be one of ${RULE_TYPES.join(', ')}`);
  }
  const parameters = {};
  const targetProducts = Array.isArray(rule.targetProducts) ? rule.targetProducts : [];
  if (rule.type === 'accrual_percent' || rule.type === 'discount_percent') {
    if (!Number.isInteger(rule.percent) || rule.percent < (rule.type === 'discount_percent' ? 1 : 0) || rule.percent > 100) {
      throw new Error(`rule.percent must be an integer 0-100 (discount 1-100)`);
    }
    parameters.percent = rule.percent;
    if (rule.type === 'accrual_percent') parameters.rounding = 'round';
  } else if (rule.type === 'accrual_fixed') {
    if (!Number.isInteger(rule.points) || rule.points < 1 || rule.points > 1_000_000) {
      throw new Error('rule.points must be an integer 1..1_000_000');
    }
    parameters.points = rule.points;
    if (rule.expiresAfterDays !== undefined) {
      if (!Number.isInteger(rule.expiresAfterDays) || rule.expiresAfterDays < 1) {
        throw new Error('rule.expiresAfterDays must be an integer >= 1');
      }
      parameters.expiresAfterDays = rule.expiresAfterDays;
    }
  } else {
    if (!Number.isInteger(rule.amountMinor) || rule.amountMinor < 1 || rule.amountMinor > 10_000_000) {
      throw new Error('rule.amountMinor must be kopecks, integer 1..10_000_000');
    }
    parameters.amountMinor = rule.amountMinor;
    if (targetProducts.some((name) => typeof name !== 'string' || !name.trim())) {
      throw new Error('rule.targetProducts must be an array of non-empty product names');
    }
  }
  return { ruleType: rule.type, parameters, targetProducts };
}

function parseConditions(raw) {
  const conditions = raw.conditions;
  if (conditions === undefined || conditions === null) return null;
  const result = {};
  if (Array.isArray(conditions.products)) {
    if (conditions.products.some((name) => typeof name !== 'string' || !name.trim())) {
      throw new Error('conditions.products must be an array of non-empty product names');
    }
    if (!Number.isInteger(conditions.minQtyPerItem) || conditions.minQtyPerItem < 1) {
      throw new Error('conditions.minQtyPerItem must be an integer >= 1');
    }
    result.products = {
      names: conditions.products,
      minQtyPerItem: conditions.minQtyPerItem,
    };
  }
  if (Array.isArray(conditions.daysOfWeek)) {
    const days = conditions.daysOfWeek;
    if (
      days.length === 0 ||
      days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)
    ) {
      throw new Error('conditions.daysOfWeek must be integers 1..7');
    }
    result.daysOfWeek = [...days].sort((a, b) => a - b);
  }
  if (Object.keys(result).length === 0) {
    throw new Error('conditions must set products and/or daysOfWeek');
  }
  return result;
}

function parseLimits(raw) {
  const limits = raw.limits;
  if (limits === undefined || limits === null) return null;
  const perMember = limits.perMember;
  if (perMember === undefined || perMember === null) return null;
  if (
    !Number.isInteger(perMember.count) ||
    perMember.count < 1 ||
    !(LIMIT_PERIODS.includes(perMember.period ?? 'all_time'))
  ) {
    throw new Error('limits.perMember must be { count >= 1, period: all_time|per_day|per_week|per_month }');
  }
  return { perMember: { count: perMember.count, period: perMember.period ?? 'all_time' } };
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
    const rule = parseRule(raw);
    const conditions = parseConditions(raw);
    const limits = parseLimits(raw);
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
      rule,
      conditions,
      limits,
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
  const products = await sql`
    select t.slug as tenant, p.external_id, p.name
    from moysklad_products p join tenants t on t.id = p.tenant_id
    where p.archived_at is null`;
  // Exact (trimmed, case-insensitive) name match; first hit wins.
  const productByName = new Map(
    products.map((p) => [`${p.tenant}:${p.name.trim().toLowerCase()}`, p.external_id]),
  );
  const existing = await sql`select id, tenant_id, title, status from promotions`;
  const existingByKey = new Map(
    existing.map((p) => [`${p.tenant_id}:${p.title}`, p]),
  );

  let created = 0;
  let updated = 0;
  let skipped = 0;
  for (const p of plan) {
    const tenantId = tenantBySlug.get(p.tenant);

    // Resolve product names to MoySklad ids.
    const resolve = (names) => {
      const ids = [];
      const missing = [];
      for (const name of names) {
        const id = productByName.get(`${p.tenant}:${name.trim().toLowerCase()}`);
        if (id) ids.push(id);
        else missing.push(name);
      }
      return { ids, missing };
    };
    const trigger = p.conditions?.products
      ? resolve(p.conditions.products.names)
      : { ids: [], missing: [] };
    const targets = resolve(p.rule.targetProducts);
    const missing = [...trigger.missing, ...targets.missing];
    if (missing.length > 0) {
      console.error(
        `ABORT: [${p.tenant}] ${p.title} — products not found in moysklad_products:\n` +
          missing.map((name) => `  - ${name}`).join('\n'),
      );
      process.exit(1);
    }

    const conditionsJson = {};
    if (trigger.ids.length > 0) {
      conditionsJson.products = {
        externalIds: trigger.ids,
        minQtyPerItem: p.conditions.products.minQtyPerItem,
      };
    }
    if (p.conditions?.daysOfWeek) {
      conditionsJson.daysOfWeek = p.conditions.daysOfWeek;
    }
    const limitsJson = p.limits ?? {};

    // Discount targets (ADR 0023): resolved product ids go into the rule
    // parameters; an empty target list keeps the rule "all positions".
    const parameters = { ...p.rule.parameters };
    if (p.rule.ruleType === 'discount_fixed' && targets.ids.length > 0) {
      parameters.targetExternalIds = targets.ids;
    }

    const storeIds = [];
    for (const name of p.stores) {
      const storeId = storeByName.get(`${p.tenant}:${name.trim().toLowerCase()}`);
      if (!storeId) throw new Error(`store "${name}" not found in tenant ${p.tenant}`);
      storeIds.push(storeId);
    }

    const rule = p.rule;
    const summary =
      `${rule.ruleType} ${JSON.stringify(parameters)}` +
      `${Object.keys(conditionsJson).length ? `, conditions: ${Object.keys(conditionsJson).join('+')}` : ''}` +
      `${limitsJson.perMember ? `, limit ${limitsJson.perMember.count}/${limitsJson.perMember.period}` : ''}` +
      `${storeIds.length ? `, stores: ${p.stores.join(', ')}` : ', all stores'}`;

    const existingRow = existingByKey.get(`${tenantId}:${p.title}`);
    if (existingRow && existingRow.status !== 'draft') {
      console.log(`SKIP (exists, ${existingRow.status}): [${p.tenant}] ${p.title}`);
      skipped += 1;
      continue;
    }

    if (existingRow) {
      console.log(`${apply ? 'UPDATE DRAFT' : 'WOULD UPDATE DRAFT'}: [${p.tenant}] ${p.title} (${summary})`);
    } else {
      console.log(
        `${apply ? 'CREATE' : 'WOULD CREATE'}: [${p.tenant}] ${p.title} (${summary}, status ${p.status}` +
          `${p.startsAt ? `, ${p.startsAt.toISOString().slice(0, 10)}` : ''}` +
          `${p.endsAt ? ` → ${p.endsAt.toISOString().slice(0, 10)}` : ''})`,
      );
    }

    if (apply) {
      await sql.begin(async (tx) => {
        let promotionId = existingRow?.id;
        if (existingRow) {
          await tx`
            update promotions set
              description = ${p.description},
              status = ${p.status},
              starts_at = ${p.startsAt},
              ends_at = ${p.endsAt},
              priority = ${p.priority},
              combination_mode = ${p.combinationMode},
              limits = ${tx.json(limitsJson)},
              conditions = ${tx.json(conditionsJson)},
              updated_at = now()
            where id = ${promotionId}`;
          await tx`delete from promotion_rules where promotion_id = ${promotionId}`;
          await tx`delete from promotion_stores where promotion_id = ${promotionId}`;
        } else {
          const [row] = await tx`
            insert into promotions
              (tenant_id, title, description, status, starts_at, ends_at, timezone,
               priority, combination_mode, limits, audience, conditions)
            values
              (${tenantId}, ${p.title}, ${p.description}, ${p.status},
               ${p.startsAt}, ${p.endsAt}, 'Europe/Moscow',
               ${p.priority}, ${p.combinationMode},
               ${tx.json(limitsJson)}, '{}'::jsonb, ${tx.json(conditionsJson)})
            returning id`;
          promotionId = row.id;
        }
        await tx`
          insert into promotion_rules (promotion_id, rule_type, parameters)
          values (${promotionId}, ${rule.ruleType}, ${tx.json(parameters)})`;
        for (const storeId of storeIds) {
          await tx`
            insert into promotion_stores (promotion_id, store_id)
            values (${promotionId}, ${storeId})
            on conflict do nothing`;
        }
      });
      if (existingRow) updated += 1;
      else created += 1;
      existingByKey.set(`${tenantId}:${p.title}`, { id: null, status: p.status });
    }
  }

  console.log(
    `${apply ? 'Done' : 'Dry run (no writes; pass --apply to execute)'}: ` +
      `${created} to create, ${updated} drafts updated, ${skipped} skipped as existing.`,
  );
} finally {
  await sql.end();
}
