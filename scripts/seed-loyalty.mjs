#!/usr/bin/env node
/**
 * Sets up the Loya program for both networks (ProHook, Bunker):
 * creates the tenants when missing and enables the tiered_cashback rule
 * (3% + 1% per 3000 RUB/month; Свой from 10 000, Босс from 20 000).
 * Flat accrual_percent rules of the same network are archived so the
 * personal cashback is the single active accrual rule. Idempotent.
 *
 * Also seeds tenants.settings.programTerms — the marketing copy of the
 * program shown by the website cabinets (earn/spend rates, payment cap).
 * Derived from the rule: a point is worth a rouble, base cashback 3%
 * → 33.3 ₽ of purchase earn 1 point; admins can override via the API.
 *
 * Usage: DATABASE_URL=... node scripts/seed-loyalty.mjs
 */
import postgres from 'postgres';

const NETWORKS = [
  { slug: 'prohook', name: 'ProHook' },
  { slug: 'bunker', name: 'Бункер' },
];

const LOYA_RULE = {
  name: 'Лоя: личный кешбэк',
  parameters: {
    ruleType: 'tiered_cashback',
    basePercent: 3,
    stepMinor: 300_000, // 3000 ₽
    stepPercent: 1,
    tiers: [
      { key: 'friend', name: 'Друг', thresholdMinor: 0 },
      { key: 'insider', name: 'Свой', thresholdMinor: 1_000_000 }, // 10 000 ₽
      { key: 'boss', name: 'Босс', thresholdMinor: 2_000_000 }, // 20 000 ₽
    ],
  },
};

const PROGRAM_TERMS = {
  name: 'Лоя',
  earnRateRoublesToPoint: 33.3, // 3% cashback, 1 point = 1 ₽
  spendRatePointsToRouble: 1,
  maxPaidRatePercents: 100, // no redemption_cap rule → up to the whole purchase
  earnWhileRedeeming: false, // points-paid part never earns (member_period_stats)
};

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const sql = postgres(url, { max: 1 });
try {
  for (const network of NETWORKS) {
    const [tenant] = await sql`
      insert into tenants (slug, name) values (${network.slug}, ${network.name})
      on conflict (slug) do update set name = ${network.name}
      returning id, slug, settings`;
    console.log(`tenant ${tenant.slug}: ${tenant.id}`);

    // Program terms for the website cabinets; merged in JS, written via
    // sql.json() (a plain stringified parameter gets double-encoded into a
    // jsonb string scalar by postgres.js). Normalizes corrupted non-object
    // settings (an array from older writes); never overwrites an explicitly
    // set programTerms.
    const current =
      tenant.settings &&
      typeof tenant.settings === 'object' &&
      !Array.isArray(tenant.settings)
        ? tenant.settings
        : {};
    if (!current.programTerms) {
      const merged = { ...current, programTerms: PROGRAM_TERMS };
      const result = await sql`
        update tenants set settings = ${sql.json(merged)}, updated_at = now()
        where id = ${tenant.id} returning settings -> 'programTerms' ->> 'name' as name`;
      console.log(
        `  seeded settings.programTerms (verified: ${result[0]?.name ?? 'MISSING!'})`,
      );
    }

    // Archive competing flat accrual rules so tiered is the only active one.
    const archived = await sql`
      update loyalty_rules set status = 'archived', updated_at = now()
      where tenant_id = ${tenant.id} and rule_type = 'accrual_percent'
        and status = 'active'
      returning id, name`;
    for (const rule of archived)
      console.log(`  archived flat rule: ${rule.name}`);

    const [existing] = await sql`
      select id, parameters from loyalty_rules
      where tenant_id = ${tenant.id} and rule_type = 'tiered_cashback'
        and status = 'active'
      limit 1`;
    if (existing) {
      if (typeof existing.parameters === 'string') {
        const parameters = JSON.parse(existing.parameters);
        await sql`
          update loyalty_rules set parameters = ${sql.json(parameters)}, updated_at = now()
          where id = ${existing.id}`;
        console.log(
          `  repaired tiered_cashback jsonb parameters: ${existing.id}`,
        );
      } else {
        console.log(`  tiered_cashback already active: ${existing.id}`);
      }
      continue;
    }

    const [rule] = await sql`
      insert into loyalty_rules
        (tenant_id, name, rule_type, parameters, priority, status, version)
      values
        (${tenant.id}, ${LOYA_RULE.name}, 'tiered_cashback',
         ${sql.json(LOYA_RULE.parameters)}, 1, 'active', 1)
      returning id`;
    console.log(`  enabled tiered_cashback: ${rule.id}`);
  }
  console.log('Done. Both networks run the Loya personal cashback.');
} finally {
  await sql.end();
}
