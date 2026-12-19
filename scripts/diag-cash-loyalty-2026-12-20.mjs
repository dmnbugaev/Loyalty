#!/usr/bin/env node
/**
 * Read-only prod diagnostics for the 17-19.12 cash-register and promotions
 * complaints (Telegram chat with the owner). Runs on the server with prod
 * DATABASE_URL and MoySklad tokens:
 *
 *  1. Receipt money vs purchase money per store/day (16-19.12) — receipts
 *     present in MoySklad but missing in purchases (missed accruals), and
 *     money-part mismatches (points must reduce the money part).
 *  2. Ledger flow per tenant/day: accruals, redemptions, refunds.
 *  3. Audit-action histogram 16-19.12 + notable details (manual redemptions,
 *     discount failures, unlinked sales).
 *  4. All promotions and loyalty rules of both tenants (the audit baseline).
 *  5. Non-secret integration flags from .env.
 *
 * Usage (on the server): node --env-file=.env scripts/diag-cash-loyalty-2026-12-20.mjs
 */
import postgres from 'postgres';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };
// MoySklad filter datetimes are naive Moscow time (account timezone); a `+03`
// suffix is mangled by URL decoding (plus -> space), so keep MS filters naive.
const FROM_MS = '2026-12-16 00:00:00';
const TO_MS = '2026-12-20 00:00:00';
// Postgres parameters accept the explicit offset fine.
const FROM = `${FROM_MS}+03`;
const TO = `${TO_MS}+03`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function msList(slug, entity, filter) {
  const token = process.env[slugTokenEnv[slug]];
  if (!token) throw new Error(`${slugTokenEnv[slug]} is not configured`);
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await fetch(
        `${MS_BASE}/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`,
        { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } },
      );
      if (response.status === 429 || response.status >= 500) {
        await sleep(attempt * 2000);
        continue;
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`MS GET ${entity} -> HTTP ${response.status}: ${body.slice(0, 150)}`);
      }
      page = await response.json();
      break;
    }
    rows.push(...(page.rows ?? []));
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => ((v ?? 0) / 100).toFixed(2);

const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });

try {
  const tenants = await sql`select id, slug from tenants order by slug`;

  // ---------- 1. Receipt money vs purchase money ----------
  for (const tenant of tenants) {
    const slug = tenant.slug;
    console.log(`\n===== ${slug}: receipts vs purchases 16-19.12 =====`);
    const demands = await msList(slug, 'retaildemand', `filter=moment>=${FROM_MS};moment<=${TO_MS}&expand=agent`);
    const receipts = new Map();
    let withAgent = 0;
    for (const d of demands) {
      const storeMsId = d.store?.meta?.href?.split('/').pop() ?? '?';
      const day = d.moment.slice(0, 10);
      const agentName = d.agent?.name ?? null;
      if (agentName) withAgent += 1;
      receipts.set(`${storeMsId}|${day}|${d.id}`, {
        msId: storeMsId,
        day,
        id: d.id,
        number: d.name,
        sum: d.sum ?? 0,
        paid: (d.cashSum ?? 0) + (d.noCashSum ?? 0),
        agentId: d.agent?.meta?.href?.split('/').pop() ?? null,
        agent: agentName,
      });
    }
    const purchaseRows = await sql`
      select s.external_id, to_char(p.purchased_at, 'YYYY-MM-DD') as day, p.external_ref,
             p.amount_minor
      from purchases p
      join stores s on s.id = p.store_id
      where p.tenant_id = ${tenant.id}
        and p.purchased_at >= ${FROM} and p.purchased_at < ${TO}
        and p.external_ref is not null`;
    const purchases = new Map();
    const byStoreDayPurchases = new Map();
    const refPrefixCounts = new Map();
    for (const row of purchaseRows) {
      // externalRef is `ms:retaildemand:<uuid>` / `ms:loyaltyapi:<uuid>` /
      // `teyca:...` — the trailing id is the matching key, not the number.
      const refId = row.external_ref.split(':').pop() ?? row.external_ref;
      const prefix = row.external_ref.split(':').slice(0, 2).join(':');
      refPrefixCounts.set(prefix, (refPrefixCounts.get(prefix) ?? 0) + 1);
      purchases.set(refId, Number(row.amount_minor));
      const dayKey = `${row.external_id}|${row.day}`;
      const agg = byStoreDayPurchases.get(dayKey) ?? { count: 0, money: 0 };
      agg.count += 1;
      agg.money += Number(row.amount_minor);
      byStoreDayPurchases.set(dayKey, agg);
    }
    const refLines = [...refPrefixCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}=${n}`).join(', ');
    console.log(`purchases by ref prefix: ${refLines || 'none'}`);
    const byStoreDayReceipts = new Map();
    for (const r of receipts.values()) {
      const key = `${r.msId}|${r.day}`;
      const agg = byStoreDayReceipts.get(key) ?? { count: 0, paid: 0 };
      agg.count += 1;
      agg.paid += r.paid;
      byStoreDayReceipts.set(key, agg);
    }
    const storeNames = await sql`select external_id, name from stores where tenant_id = ${tenant.id}`;
    const nameById = new Map(storeNames.map((s) => [s.external_id, s.name]));
    console.log('store | day | receipts count/paid | purchases count/money | delta');
    for (const key of [...new Set([...byStoreDayReceipts.keys(), ...byStoreDayPurchases.keys()])].sort()) {
      const r = byStoreDayReceipts.get(key) ?? { count: 0, paid: 0 };
      const p = byStoreDayPurchases.get(key) ?? { count: 0, money: 0 };
      const [msId, day] = key.split('|');
      if (r.count === p.count && Math.abs(r.paid - p.money) < 200) continue;
      console.log(
        `${(nameById.get(msId) ?? msId).slice(0, 26)} | ${day} | чеки ${r.count}/${money(r.paid)} | покупки ${p.count}/${money(p.money)} | Δ ${money(r.paid - p.money)}`,
      );
    }
    // Receipts whose agent is set but no purchase exists (missed accrual) — sample
    const missing = [];
    for (const r of receipts.values()) {
      if (!r.agent) continue;
      if (!purchases.has(r.id)) missing.push(r);
    }
    console.log(`receipts WITH agent but NO purchase row: ${missing.length}`);
    for (const r of missing.slice(0, 15)) {
      console.log(`  ${r.day} ${r.number} ${(nameById.get(r.msId) ?? '?').slice(0, 22)} | сумма ${money(r.sum)} paid ${money(r.paid)} | ${r.agent.slice(0, 24)}`);
    }
    const unagent = [...receipts.values()].filter((r) => !r.agent);
    console.log(`receipts without agent (no buyer attached): ${unagent.length} of ${receipts.size} (with agent: ${withAgent})`);
  }

  // ---------- 2. Ledger flow ----------
  console.log(`\n===== ledger flow per tenant/day 16-19.12 =====`);
  const flow = await sql`
    select t.slug, to_char(l.created_at, 'YYYY-MM-DD') as day, l.entry_type,
           count(*) as n, sum(l.points) as pts
    from ledger_entries l join tenants t on t.id = l.tenant_id
    where l.created_at >= ${FROM} and l.created_at < ${TO}
    group by t.slug, day, l.entry_type
    order by t.slug, day, l.entry_type`;
  for (const row of flow) console.log(`${row.slug} ${row.day} ${row.entry_type}: ${row.n} entries, ${row.pts} points`);

  // ---------- 3. Audit histogram ----------
  console.log(`\n===== audit action histogram 16-19.12 =====`);
  const hist = await sql`
    select t.slug, a.action, count(*) as n
    from audit_logs a join tenants t on t.id = a.tenant_id
    where a.created_at >= ${FROM} and a.created_at < ${TO}
      and a.action like 'loyaltyapi.%' or (a.created_at >= ${FROM} and a.created_at < ${TO}
      and a.action in ('promotion.discount_applied','promotion.discount_failed','redemption.discount_applied','redemption.discount_failed','redemption.discount_skipped','moysklad.discount_failed','moysklad.discount_ineffective'))
    group by t.slug, a.action order by t.slug, n desc`;
  for (const row of hist) console.log(`${row.slug} ${row.action}: ${row.n}`);

  console.log(`\n----- manual redemptions / unlinked sales (details) -----`);
  const manual = await sql`
    select t.slug, a.created_at, a.action, a.details
    from audit_logs a join tenants t on t.id = a.tenant_id
    where a.created_at >= ${FROM} and a.created_at < ${TO}
      and a.action in ('loyaltyapi.sale.manual_redemption','loyaltyapi.sale.unlinked','redemption.discount_applied','redemption.discount_failed','moysklad.discount_failed','promotion.discount_failed')
    order by a.created_at asc limit 60`;
  for (const row of manual) {
    const d = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
    console.log(`${row.slug} ${row.created_at.toISOString().slice(5, 16)} ${row.action} ${JSON.stringify(d).slice(0, 180)}`);
  }

  // ---------- 4. Promotions and rules ----------
  console.log(`\n===== promotions (all) =====`);
  const promos = await sql`
    select t.slug, p.id, p.title, p.status, p.priority, p.starts_at, p.ends_at,
           p.combination_mode, p.conditions, p.limits, p.audience,
           coalesce(json_agg(json_build_object('type', pr.rule_type, 'params', pr.parameters)) filter (where pr.id is not null), '[]') as rules
    from promotions p
    join tenants t on t.id = p.tenant_id
    left join promotion_rules pr on pr.promotion_id = p.id
    group by t.slug, p.id, p.title, p.status, p.priority, p.starts_at, p.ends_at, p.combination_mode, p.conditions, p.limits, p.audience
    order by t.slug, p.status, p.priority`;
  for (const p of promos) {
    console.log(
      `[${p.slug}] ${p.title} | ${p.status} | prio ${p.priority} | ${p.starts_at?.toISOString?.().slice(0, 10) ?? '—'} .. ${p.ends_at?.toISOString?.().slice(0, 10) ?? '—'} | stack ${p.combination_mode}`,
    );
    for (const r of p.rules) console.log(`    rule ${r.type}: ${JSON.stringify(r.params).slice(0, 200)}`);
    if (p.conditions && Object.keys(p.conditions).length) console.log(`    conditions: ${JSON.stringify(p.conditions).slice(0, 300)}`);
    if (p.audience && Object.keys(p.audience).length) console.log(`    audience: ${JSON.stringify(p.audience).slice(0, 160)}`);
    if (p.limits && Object.keys(p.limits).length) console.log(`    limits: ${JSON.stringify(p.limits).slice(0, 160)}`);
  }

  console.log(`\n===== loyalty rules =====`);
  const rules = await sql`
    select t.slug, r.name, r.rule_type, r.status, r.priority, r.parameters, r.valid_from, r.valid_to
    from loyalty_rules r join tenants t on t.id = r.tenant_id
    order by t.slug, r.status, r.priority`;
  for (const r of rules) {
    console.log(
      `[${r.slug}] ${r.name} | ${r.rule_type} | ${r.status} | prio ${r.priority} | ${r.valid_from?.toISOString?.().slice(0, 10) ?? '—'} .. ${r.valid_to?.toISOString?.().slice(0, 10) ?? '—'} | ${JSON.stringify(r.parameters).slice(0, 220)}`,
    );
  }

  // ---------- 5. Integration flags ----------
  console.log(`\n===== non-secret integration flags =====`);
  const interesting = [
    'LOYALTY_API_TENANTS', 'MOYSKLAD_DISCOUNT_ENABLED', 'MOYSKLAD_REDEMPTION_ENABLED',
    'MOYSKLAD_BALANCE_PUSH_TENANTS', 'MOYSKLAD_POLL_TENANTS', 'MOYSKLAD_POLLER_TENANTS',
    'OTP_CONFIRMATION_DISABLED', 'LOYALTY_API_MANUAL_REDEMPTION',
  ];
  for (const name of interesting) {
    if (process.env[name] !== undefined) console.log(`${name}=${process.env[name]}`);
    else console.log(`${name}=(unset)`);
  }

  // ---------- 6. Accrual sources per tenant/day ----------
  console.log(`\n===== ledger accrual sources per tenant/day =====`);
  const sources = await sql`
    select t.slug, to_char(l.created_at, 'YYYY-MM-DD') as day, l.source,
           count(*) as n, sum(l.points) as pts
    from ledger_entries l join tenants t on t.id = l.tenant_id
    where l.created_at >= ${FROM} and l.created_at < ${TO} and l.entry_type = 'accrual'
    group by t.slug, day, l.source
    order by t.slug, day, l.source`;
  for (const row of sources) console.log(`${row.slug} ${row.day} ${row.source}: ${row.n} entries, ${row.pts} points`);

  // ---------- 7. Vendor app / loyalty program status ----------
  console.log(`\n===== system_settings (integration state) =====`);
  const settings = await sql`
    select key, value from system_settings
    where key ilike '%app%' or key ilike '%loyalty%' or key ilike '%activation%'
       or key ilike '%vendor%' or key ilike '%poller%' or key ilike '%cursor%'
    order by key`;
  for (const row of settings) console.log(`${row.key} = ${JSON.stringify(row.value).slice(0, 200)}`);

  // ---------- 8. MoySklad bonus programs ----------
  for (const slug of Object.keys(slugTokenEnv)) {
    try {
      const programs = await msList(slug, 'bonusprogram');
      console.log(`\n[${slug}] MS bonus programs: ${programs.length}`);
      for (const p of programs) {
        console.log(`  ${p.name} | active=${p.active} | allAgents=${p.allAgents} | archived=${p.archived ?? false} | updated=${p.updated?.slice(0, 16)}`);
      }
    } catch (error) {
      console.log(`[${slug}] bonusprogram: ${error.message.slice(0, 120)}`);
    }
  }

  // ---------- 9. The unlinked finalize receipts ----------
  console.log(`\n===== loyaltyapi.sale.unlinked receipts =====`);
  const unlinked = await sql`
    select t.slug, a.created_at, a.details
    from audit_logs a join tenants t on t.id = a.tenant_id
    where a.created_at >= ${FROM} and a.created_at < ${TO}
      and a.action = 'loyaltyapi.sale.unlinked' order by a.created_at`;
  for (const row of unlinked) {
    const d = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
    console.log(`${row.slug} ${row.created_at.toISOString().slice(5, 19)} receipt=${d.receiptId} money=${d.moneyMinor}`);
  }

  // ---------- 10. ProHook receipt 09768 patch at 17.12 10:54 ----------
  console.log(`\n===== audit trail around 17.12 10:54 (receipt 09768 patch) =====`);
  const trail = await sql`
    select t.slug, a.created_at, a.action, a.details
    from audit_logs a join tenants t on t.id = a.tenant_id
    where a.created_at >= '2026-12-17 07:00:00+03' and a.created_at < '2026-12-17 12:00:00+03'
    order by a.created_at asc limit 40`;
  for (const row of trail) {
    const d = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
    console.log(`${row.slug} ${row.created_at.toISOString().slice(5, 19)} ${row.action} ${JSON.stringify(d).slice(0, 160)}`);
  }
} finally {
  await sql.end();
}
