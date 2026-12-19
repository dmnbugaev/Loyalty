#!/usr/bin/env node
/**
 * Read-only diagnostics for the Bunker POS pilot (Магазин Чапаева, 20.12):
 *  - every Bunker return document of 16-20.12 and whether Loya compensated
 *    it (audit: return.compensated / return.unhandled / return.failed);
 *  - the buyer's (79873016417, Бугаев) receipts, purchases and ledger
 *    entries of the last 3 days — did the POS sale accrue, did the suffix
 *    source (balance push) have anything to push;
 *  - LoyaltyAPI readiness flags for the Bunker install (booleans only).
 *
 * Usage (on the server): node --env-file=.env scripts/diag-bunker-returns-2026-12-20.mjs
 */
import postgres from 'postgres';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const FROM_MS = '2026-12-16 00:00:00';
const TO_MS = '2026-12-21 00:00:00';
const BUYER_PHONE = '79873016417';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function msList(path) {
  const token = process.env.MOYSKLAD_TOKEN_BUNKER;
  if (!token) throw new Error('MOYSKLAD_TOKEN_BUNKER is not configured');
  const rows = [];
  let offset = 0;
  for (;;) {
    let page;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await fetch(`${MS_BASE}${path}&offset=${offset}&limit=100`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
      });
      if (response.status === 429 || response.status >= 500) {
        await sleep(attempt * 2000);
        continue;
      }
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new Error(`MS GET ${path} -> HTTP ${response.status}: ${body.slice(0, 150)}`);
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
  const [bunker] = await sql`select id, slug from tenants where slug = 'bunker'`;

  console.log('===== bunker returns 16-20.12 (MoySklad) =====');
  const returns = await msList(`/entity/retailsalesreturn?filter=moment>=${FROM_MS};moment<=${TO_MS}&expand=agent`);
  for (const r of returns) {
    console.log(
      `${r.moment.slice(5, 16)} | ${r.name} | сумма ${money(r.sum)} | нал ${money(r.cashSum)} / безнал ${money(r.noCashSum)} | agent ${r.agent?.name?.slice(0, 28) ?? '—'}`,
    );
  }

  console.log('\n===== our return handling (audit) =====');
  const audits = await sql`
    select a.action, a.created_at, a.entity_id, a.details
    from audit_logs a
    where a.tenant_id = ${bunker.id}
      and a.created_at >= ${`${FROM_MS}+03`} and a.created_at < ${`${TO_MS}+03`}
      and (a.action like 'return.%' or a.action like 'loyaltyapi.return%')
    order by a.created_at`;
  for (const row of audits) {
    const d = typeof row.details === 'string' ? JSON.parse(row.details) : row.details;
    console.log(`${row.created_at.toISOString().slice(5, 19)} ${row.action} ${(row.entity_id ?? '').slice(0, 8)} ${JSON.stringify(d).slice(0, 200)}`);
  }
  if (audits.length === 0) console.log('(no return audit rows)');

  console.log(`\n===== buyer ${BUYER_PHONE}: receipts, purchases, ledger (last 3 days) =====`);
  const demands = await msList(`/entity/retaildemand?filter=moment>=${FROM_MS};moment<=${TO_MS}&expand=agent`);
  const buyer = demands.filter((d) => (d.agent?.phone ?? '').replace(/\D/g, '').endsWith(BUYER_PHONE.slice(1)));
  for (const d of buyer) {
    console.log(`MS receipt ${d.moment.slice(5, 16)} ${d.name} сумма ${money(d.sum)} нал ${money(d.cashSum)} / безнал ${money(d.noCashSum)} id=${d.id}`);
  }
  if (buyer.length === 0) console.log('(no MS receipts with this buyer in the window)');
  const memberRows = await sql`
    select m.id, m.last_name, m.first_name, a.balance_points,
           m.external_refs->>'msCounterpartyId' as ms_id
    from members m join accounts a on a.member_id = m.id
    where m.tenant_id = ${bunker.id} and m.phone in (${BUYER_PHONE}, ${`+${BUYER_PHONE}`}, ${`8${BUYER_PHONE.slice(1)}`})`;
  for (const m of memberRows) {
    console.log(`member ${m.id} ${m.last_name ?? ''} ${m.first_name ?? ''} | баланс ${m.balance_points} | msCounterparty ${m.ms_id}`);
    const purchases = await sql`
      select p.external_ref, p.amount_minor, to_char(p.purchased_at, 'MM-DD HH24:MI') as at
      from purchases p where p.member_id = ${m.id} and p.purchased_at >= ${`${FROM_MS}+03`}
      order by p.purchased_at desc limit 10`;
    for (const p of purchases) console.log(`  purchase ${p.at} ${(p.external_ref ?? '').slice(0, 50)} ${money(p.amount_minor)}`);
    const entries = await sql`
      select l.entry_type, l.points, to_char(l.created_at, 'MM-DD HH24:MI') as at, l.reason
      from ledger_entries l join accounts a on a.id = l.account_id
      where a.member_id = ${m.id} and l.created_at >= ${`${FROM_MS}+03`}
      order by l.created_at desc limit 15`;
    for (const e of entries) console.log(`  ledger ${e.at} ${e.entry_type} ${e.points} ${e.reason?.slice(0, 40) ?? ''}`);
  }
  if (memberRows.length === 0) console.log('(no Loya member with this phone)');

  console.log('\n===== LoyaltyAPI readiness for the Bunker install =====');
  console.log(`LOYALTY_API_KEY_BUNKER set: ${process.env.LOYALTY_API_KEY_BUNKER ? 'yes' : 'NO'}`);
  console.log(`LOYALTY_API_TENANTS: ${process.env.LOYALTY_API_TENANTS ?? '(unset)'}`);
  console.log(`MS_VENDOR_APP credentials set: ${process.env.MS_VENDOR_APP_ID ? 'yes' : 'NO'}`);
} finally {
  await sql.end();
}
