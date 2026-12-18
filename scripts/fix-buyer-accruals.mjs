#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): receipts the updated POS punched on the
 * generic "Розничный покупатель" instead of the actual buyer — assign the
 * buyer's MoySklad counterparty to the receipt so the legacy intake accrues
 * points by the book (member resolution by msCounterpartyId).
 *
 * Targets:
 *   79085466869 → receipt 16511 (549 RUB, Тульская 49д)
 *   79271131115 → receipt 10183 (350 RUB, Мичурина 51)
 *   79172048229 → receipt 10184 (1098 RUB, Мичурина 51)
 *   89939750466 (Вероника) → receipt with sum 184800 + member health report
 *
 * Run: node --env-file=.env scripts/fix-buyer-accruals.mjs [--apply]
 * Dry-run by default; --apply writes agent changes to MoySklad receipts.
 */
import postgres from 'postgres';

const APPLY = process.argv.includes('--apply');
const sql = postgres(process.env.DATABASE_URL, { prepare: false, max: 1 });
const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const base = 'https://api.moysklad.ru/api/remap/1.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ms(path, init) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(base + path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8', 'Content-Type': 'application/json', ...init?.headers },
    });
    if (r.status === 429) {
      await sleep(3000);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }
  throw new Error('429 exhausted');
}

const TARGETS = [
  { phone: '79085466869', receiptName: '16511', sum: 54900 },
  { phone: '79271131115', receiptName: '10183', sum: 35000 },
  { phone: '79172048229', receiptName: '10184', sum: 109800 },
  { phone: '89939750466', receiptName: null, sum: 184800 }, // Вероника
];

const normalized = (p) => (p.length === 10 ? `7${p}` : p.length === 11 && p.startsWith('8') ? `7${p.slice(1)}` : p);

// Receipts of the whole network since the morning
const receipts = await ms('/entity/retaildemand?filter=moment%3E=2026-12-18%2006:00:00&limit=100&order=moment,asc&expand=agent');
const byName = new Map(receipts.rows.map((d) => [d.name, d]));

for (const target of TARGETS) {
  const phone = normalized(target.phone);
  console.log(`\n=== ${target.phone} → receipt ${target.receiptName ?? '(sum ' + target.sum / 100 + ')'} ===`);
  const member = await sql`
    select m.id, m.phone, m.first_name, m.last_name, m.card_number, m.external_refs,
           a.balance_points
    from members m
    left join accounts a on a.member_id = m.id
    where m.tenant_id = (select id from tenants where slug = 'prohook')
      and right(m.phone, 10) = ${phone.slice(-10)}
    limit 1`;
  if (member.length === 0) {
    console.log('  MEMBER: not found — needs manual handling');
    continue;
  }
  const m = member[0];
  const msId = m.external_refs?.msCounterpartyId ?? null;
  console.log(`  MEMBER: card=${m.card_number} balance=${m.balance_points} phone=${m.phone} name=${m.first_name || ''} ${m.last_name || ''} msId=${msId ?? 'NONE'}`);
  if (!msId) {
    console.log('  NO msCounterpartyId link — cannot assign agent; manual handling');
    continue;
  }

  const doc = target.receiptName ? byName.get(target.receiptName) : (receipts.rows.find((d) => d.sum === target.sum) || null);
  if (!doc) {
    console.log('  RECEIPT: not found in MoySklad (not punched? different sum?)');
    continue;
  }
  const agentHref = doc.agent?.meta?.href || '';
  const already = agentHref.includes(msId);
  console.log(`  RECEIPT: ${doc.name} ${doc.moment.slice(5, 16)} sum=${doc.sum} agent=${agentHref.includes('0c5306b0') ? 'Розничный покупатель' : agentHref.slice(-36)}${already ? ' (already assigned)' : ''}`);
  if (already) continue;

  if (!APPLY) {
    console.log('  DRY-RUN: would assign the buyer counterparty to this receipt');
    continue;
  }
  await ms(`/entity/retaildemand/${doc.id}`, {
    method: 'PUT',
    body: JSON.stringify({ ...doc, agent: { meta: { href: `${base}/entity/counterparty/${msId}` } } }),
  });
  console.log('  ASSIGNED buyer to receipt — intake will accrue on the UPDATE');
  await sleep(400);
}

await sql.end();
