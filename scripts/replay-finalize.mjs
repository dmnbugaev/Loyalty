#!/usr/bin/env node
/**
 * Replays the LoyaltyAPI finalize (POST /retaildemand) for MoySklad demand
 * ids whose sale never reached the loyalty ledger — e.g. receipts finalized
 * while the MoySklad API was blocked (2026-12-27 11:37–16:22 MSK) and the
 * register could not reach the loyalty endpoints. Idempotent per receipt id
 * (the same contract the register uses), so replays are safe.
 *
 * Run ON the server (hits localhost:PORT with the local API key):
 *   node --env-file=.env scripts/replay-finalize.mjs <demandId> [demandId...]
 */
import postgres from "postgres";

const demandIds = process.argv.slice(2).filter(Boolean);
if (demandIds.length === 0) {
  console.error("usage: node scripts/replay-finalize.mjs <demandId> [demandId...]");
  process.exit(1);
}
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const key = process.env.LOYALTY_API_KEY_PROHOOK;
const apiBase = process.env.REPLAY_API_BASE ?? `http://127.0.0.1:${process.env.PORT ?? 3100}`;
const probe = process.env.REPLAY_DATABASE_URL ?? process.env.DATABASE_URL;
const sql = probe ? postgres(probe, { max: 1 }) : null;
const MS = "https://api.moysklad.ru/api/remap/1.2";
const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const msHeaders = { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" };

for (const id of demandIds) {
  const r = await fetch(`${MS}/entity/retaildemand/${id}?expand=positions,agent`, {
    headers: msHeaders,
  });
  if (!r.ok) {
    console.log(`${id}: МойСклад ${r.status} — документ недоступен`);
    continue;
  }
  const d = await r.json();
  const agentId = d.agent?.meta?.href?.match(uuidRe)?.[0];
  const body = {
    retailStore: d.store
      ? { meta: { href: d.store.meta.href, id: d.store.meta.href.match(uuidRe)?.[0], type: "store" } }
      : undefined,
    meta: { href: d.meta.href, id: d.id, type: "retaildemand" },
    agent: agentId
      ? { meta: { href: d.agent.meta.href, id: agentId, type: "counterparty" }, id: agentId }
      : undefined,
    name: d.name,
    moment: d.moment,
    positions: (d.positions?.rows ?? []).map((p) => ({
      assortment: {
        meta: { href: p.assortment.meta.href, id: p.assortment.meta.href.match(uuidRe)?.[0], idType: "native", type: "product" },
      },
      quantity: p.quantity,
      price: p.price / 100,
    })),
    bonusProgram: { bonusValueToSpend: 0, bonusValueToEarn: 0 },
    cashSum: (d.cashSum ?? 0) / 100,
    noCashSum: (d.noCashSum ?? 0) / 100,
  };
  const res = await fetch(`${apiBase}/v1/ms-loyalty/prohook/retaildemand`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Lognex-Discount-API-Auth-Token": key },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  console.log(`${id} (${d.name}, ${d.moment}): HTTP ${res.status} ${text.slice(0, 120)}`);
  if (sql && agentId) {
    const [linked] = await sql`
      select m.id as member_id, a.balance_points
      from members m join accounts a on a.member_id = m.id
      where m.tenant_id = (select id from tenants where slug = 'prohook')
        and (m.external_refs->>'msCounterpartyId' = ${agentId}
             or (m.external_refs->'msAliasCounterpartyIds' #>> '{}')::jsonb @> ${sql.json([agentId])}::jsonb)
      limit 1`;
    if (!linked) console.log(`  ⚠ контрагент ${agentId} не привязан к участнику Лои — начислять некому`);
    else console.log(`  участник: баланс ${linked.balance_points} б. (member ${linked.member_id})`);
  }
}
if (sql) await sql.end();
