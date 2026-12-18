#!/usr/bin/env node
/**
 * One-off remediation (2026-12-18): receipts the updated POS punched on the
 * generic "Розничный покупатель" instead of the actual buyer — assign the
 * buyer's MoySklad counterparty to the receipt so the legacy intake accrues
 * points by the book (member resolution by msCounterpartyId or auto-link by
 * phone). Counterparties missing in MoySklad are created with the bonus
 * program flag on.
 *
 * Targets:
 *   79085466869 → receipt 16511 (549 RUB)
 *   79271131115 → receipt 10183 (350 RUB)
 *   79172048229 → receipt 10184 (1098 RUB)
 *   89939750466 (Вероника) → receipt 03439 (1848 RUB)
 *
 * Run: node --env-file=.env scripts/fix-buyer-accruals.mjs [--apply]
 * Dry-run by default; --apply writes counterparty/receipt changes to MS.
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
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r.json();
  }
  throw new Error('429 exhausted');
}

const TARGETS = [
  { phone: '79085466869', receiptName: '16511', name: 'Галишникова Ирина' },
  { phone: '79271131115', receiptName: '10183', name: 'Воронина Алина' },
  { phone: '79172048229', receiptName: '10184', name: 'Скрепнистая Наталья' },
  { phone: '89939750466', receiptName: '03439', name: 'Вероника' },
  { phone: '89030197427', receiptName: '03440', name: 'Сергей' },
  { phone: '79279152728', receiptName: '10187', name: 'Покупатель 79279152728' },
  { phone: '9042430317', receiptName: '07324', name: 'Покупатель 9042430317' },
  { phone: '9271314228', receiptName: '16512', name: 'Покупатель 9271314228' },
  { phone: '9873847255', receiptName: '16513', name: 'Покупатель 9873847255' },
];

const receiptsPage1 = await ms('/entity/retaildemand?filter=moment%3E=2026-12-18%2008:00:00&limit=100&order=moment,asc&expand=agent');
let receiptRows = receiptsPage1.rows ?? [];
if (receiptRows.length === 100) {
  const page2 = await ms('/entity/retaildemand?filter=moment%3E=2026-12-18%2008:00:00&limit=100&offset=100&order=moment,asc&expand=agent');
  receiptRows = receiptRows.concat(page2.rows ?? []);
  await sleep(400);
}
const byName = new Map(receiptRows.map((d) => [d.name, d]));

for (const target of TARGETS) {
  const phone = target.phone.length === 10 ? `7${target.phone}` : `7${target.phone.slice(1)}`;
  console.log(`\n=== ${target.phone} → receipt ${target.receiptName} ===`);
  const member = await sql`
    select m.id, m.phone, m.first_name, m.last_name, m.card_number, m.external_refs,
           a.balance_points
    from members m
    left join accounts a on a.member_id = m.id
    where m.tenant_id = (select id from tenants where slug = 'prohook')
      and right(m.phone, 10) = ${target.phone.slice(-10)}
    limit 1`;
  let msId = member[0]?.external_refs?.msCounterpartyId ?? null;
  if (member.length === 0) {
    // No member: register one (phone only — the buyer's name is unknown),
    // plus the MoySklad counterparty with the bonus flag; the intake links
    // them itself when the receipt UPDATE arrives.
    if (!APPLY) {
      console.log('  MEMBER: not found — DRY-RUN: would register member + counterparty');
      continue;
    }
    const search = await ms(`/entity/counterparty?filter=phone=${encodeURIComponent(target.phone)}&limit=10`);
    const found = (search.rows || []).find((c) => (c.phone || '').replace(/\D/g, '').endsWith(target.phone.slice(-10)));
    let cpId;
    if (found) {
      cpId = found.id;
      console.log(`  COUNTERPARTY found by phone: ${found.name} ${cpId}`);
    } else {
      const created = await ms('/entity/counterparty', {
        method: 'POST',
        body: JSON.stringify({ name: target.name, phone: target.phone, bonusProgram: true }),
      });
      cpId = created.id;
      console.log(`  COUNTERPARTY created: ${created.name} ${cpId}`);
    }
    const card = await sql`
      select coalesce(max(m.card_number), 1000000) + 1 as next
      from members m where m.tenant_id = (select id from tenants where slug = 'prohook')`;
    const cardNumber = Number(card[0].next);
    const newMember = await sql.begin(async (tx) => {
      const [mem] = await tx`
        insert into members (tenant_id, phone, status, source, card_number, external_refs)
        values ((select id from tenants where slug = 'prohook'), ${phone}, 'active', 'import_moysklad', ${cardNumber},
                ${sql.json({ msCounterpartyId: cpId })})
        returning id, phone, card_number`;
      const [acct] = await tx`
        insert into accounts (member_id, tenant_id, status, balance_points)
        values (${mem.id}, (select id from tenants where slug = 'prohook'), 'active', 0)
        returning id`;
      return { mem, acct };
    });
    console.log(`  MEMBER created: card=${newMember.mem.card_number} id=${newMember.mem.id}`);
    msId = cpId;
  } else {
    const m = member[0];
    console.log(`  MEMBER: card=${m.card_number} balance=${m.balance_points} name=${m.first_name || ''} ${m.last_name || ''} msId=${msId ?? 'NONE'}`);
  }

  const doc = byName.get(target.receiptName);
  if (!doc) {
    console.log('  RECEIPT: not found');
    continue;
  }

  if (!msId) {
    // Find the buyer counterparty by phone, create it if the POS never did
    const search = await ms(`/entity/counterparty?filter=phone=${encodeURIComponent(target.phone)}&limit=10`);
    const found = (search.rows || []).find((c) => (c.phone || '').replace(/\D/g, '').endsWith(target.phone.slice(-10)));
    if (found) {
      msId = found.id;
      console.log(`  COUNTERPARTY found by phone: ${found.name} ${msId}`);
    } else if (!APPLY) {
      console.log('  DRY-RUN: would create counterparty (phone + bonus flag)');
    } else {
      const created = await ms('/entity/counterparty', {
        method: 'POST',
        body: JSON.stringify({ name: member[0]?.last_name ? `${member[0].last_name} ${member[0].first_name || ''}`.trim() : target.name, phone: target.phone, bonusProgram: true }),
      });
      msId = created.id;
      console.log(`  COUNTERPARTY created: ${created.name} ${msId}`);
    }
  }
  if (!msId) continue;

  const agentHref = doc.agent?.meta?.href || '';
  if (agentHref.includes(msId)) {
    console.log('  RECEIPT: buyer already assigned');
    continue;
  }
  console.log(`  RECEIPT: ${doc.name} ${doc.moment.slice(5, 16)} sum=${doc.sum} current=${agentHref.includes('0c5306b0') ? 'Розничный покупатель' : agentHref.slice(-36)}`);
  if (!APPLY) {
    console.log('  DRY-RUN: would assign the buyer to this receipt');
    continue;
  }

  // Full reload so the PUT keeps positions and does not trip on expanded
  // metadata; send only the fields MoySklad accepts on update.
  const full = await ms(`/entity/retaildemand/${doc.id}?expand=positions`);
  const body = {
    name: full.name,
    moment: full.moment,
    organization: full.organization,
    store: full.store,
    agent: { meta: { href: `${base}/entity/counterparty/${msId}`, type: 'counterparty', mediaType: 'application/json' } },
    positions: (full.positions?.rows || []).map((p) => ({
      quantity: p.quantity,
      price: p.price,
      vat: p.vat,
      assortment: p.assortment,
      slots: p.slots,
    })),
    cashSum: full.cashSum ?? 0,
    noCashSum: full.noCashSum ?? 0,
    payedSum: full.payedSum ?? 0,
    applicable: full.applicable,
    description: full.description || '',
  };
  await ms(`/entity/retaildemand/${doc.id}`, { method: 'PUT', body: JSON.stringify(body) });
  console.log('  ASSIGNED buyer to receipt — intake will accrue on the UPDATE');
  await sleep(400);
}

await sql.end();
