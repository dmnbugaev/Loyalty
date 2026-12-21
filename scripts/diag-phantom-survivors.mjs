#!/usr/bin/env node
/**
 * Survivor scan for the 2026-12-16/17 phantom discount incident (read-only).
 * The autopatch discounted receipts AFTER cash was collected, the restore
 * script reverted most — this finds every receipt of 16-17.12 that still
 * carries a position discount NOW, and separates:
 *   (a) receipts covered by the audit (promotion.discount_applied events) —
 *       the restore missed them (drift) or never got to them;
 *   (b) receipts WITHOUT audit events — must be classified manually
 *       (legit promos: Товар недели targeted, Картриджи −50 ₽, 2Gis −10%
 *       single product) — a receipt-wide ~10% across all positions is the
 *       phantom signature.
 * Per receipt: store, number, moment, sum, paid (cash+card), discount sum,
 * the phantom drift = money the till took above what the receipt now says.
 *
 * Usage (on the server): node --env-file=.env scripts/diag-phantom-survivors.mjs
 */
import postgres from 'postgres';

const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };
const FROM_MS = '2026-12-16 00:00:00';
const TO_MS = '2026-12-18 00:00:00';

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
        throw new Error(`MS GET ${entity} -> HTTP ${response.status}: ${body.slice(0, 120)}`);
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
  for (const tenant of tenants) {
    const slug = tenant.slug;
    console.log(`\n===== ${slug}: receipts 16-17.12 still carrying discounts =====`);
    // Audit: receipt ids that the incident patches touched (any discount/redemption patch).
    const audited = new Set(
      (
        await sql`
          select a.details->>'documentId' as doc_id
          from audit_logs a
          where a.tenant_id = ${tenant.id}
            and a.action in ('promotion.discount_applied', 'redemption.discount_applied')
            and a.created_at >= ${'2026-12-15 00:00:00+03'} and a.created_at < ${'2026-12-19 00:00:00+03'}
            and a.details->>'documentId' is not null`
      ).map((row) => row.doc_id),
    );
    console.log(`audit-covered receipt ids (16-18.12 patches): ${audited.size}`);

    const demands = await msList(slug, 'retaildemand', `filter=moment>=${FROM_MS};moment<=${TO_MS}`);
    let survivors = 0;
    let phantomSuspects = 0;
    const lines = [];
    for (const d of demands) {
      const positionsResponse = await fetch(
        `${MS_BASE}/entity/retaildemand/${d.id}/positions`,
        { headers: { Authorization: `Bearer ${process.env[slugTokenEnv[slug]]}`, Accept: 'application/json;charset=utf-8' } },
      );
      if (!positionsResponse.ok) continue;
      const positions = (await positionsResponse.json()).rows ?? [];
      const discounted = positions.filter((p) => Number(p.discount ?? 0) > 0);
      if (discounted.length === 0) continue;
      survivors += 1;
      const paid = (d.cashSum ?? 0) + (d.noCashSum ?? 0);
      // The position `price` was never touched by the patches (ADR 0027:
      // only the discount percent moves), so the base total is the
      // actually-collected money for a phantom receipt.
      const baseMinor = positions.reduce((acc, p) => acc + Math.round(Number(p.price ?? 0) * Number(p.quantity ?? 0)), 0);
      const discountMinor = baseMinor - Math.round(d.sum ?? 0);
      // Phantom signature: ONE percent (≈10%) across ALL positions —
      // the «Дня рождения» receipt-wide patch; targeted promos discount
      // a subset or use varied/fixed percents.
      const percents = [...new Set(discounted.map((p) => Math.round(Number(p.discount))))];
      const phantom = discounted.length === positions.length && percents.length === 1 && percents[0] >= 9 && percents[0] <= 11;
      if (phantom) phantomSuspects += 1;
      const discountPercents = [...new Set(discounted.map((p) => Number(p.discount).toFixed(2)))].join('/');
      const covered = audited.has(d.id) ? 'audit' : 'NO-AUDIT';
      lines.push(
        `${phantom ? 'ФАНТОМ?' : '       '} ${d.moment.slice(5, 16)} ${d.name} | ${covered} | скидка ${discountPercents}% на ${discounted.length}/${positions.length} поз. | база ${money(baseMinor)} | сумма ${money(d.sum)} | скидка-сумма ${money(discountMinor)} | оплачено ${money(paid)}`,
      );
      await sleep(150);
    }
    lines.sort();
    for (const line of lines) console.log(line);
    console.log(`выживших чеков со скидками: ${survivors}; с фантомной сигнатурой (−10% на все позиции): ${phantomSuspects}`);
  }
} finally {
  await sql.end();
}
