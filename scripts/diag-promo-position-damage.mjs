#!/usr/bin/env node
// Incident 2026-12-24 diagnostics: receipts whose MoySklad positions carry
// discounts, classified against a promotion's targetExternalIds list.
//
// Root cause that day: discount rules without targetExternalIds apply to
// every receipt position (ADR 0023 semantics), so "Картриджи и Испарители:
// −50 ₽ от 2 шт" (discount_fixed, no targets) discounted aromas and other
// goods in any receipt that triggered the 2-cartridges condition.
//
// Usage (on the prod host, LOYSKLAD token from env):
//   MOYSKLAD_TOKEN_PROHOOK=... node scripts/diag-promo-position-damage.mjs \
//     --targets cartridge-targets.json id1 id2 ...
//
// targets file: JSON array of MoySklad product UUIDs that are legitimately
// discounted. Positions outside the list are counted as excess (lost revenue:
// the buyer paid the discounted amount, so cash and document totals match —
// no till drift, do NOT patch receipts back, see the 17.12 incident policy).

import fs from "node:fs";

const args = process.argv.slice(2);
const targetsIdx = args.indexOf("--targets");
const targets = new Set(JSON.parse(fs.readFileSync(args[targetsIdx + 1], "utf8")));
const docIds = args.slice(targetsIdx + 2);
if (docIds.length === 0) {
  console.error("usage: --targets <file.json> <documentId...>");
  process.exit(1);
}

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!token) {
  console.error("MOYSKLAD_TOKEN_PROHOOK env var is required");
  process.exit(1);
}
const headers = {
  Authorization: `Bearer ${token}`,
  "Accept-Encoding": "gzip",
  Accept: "application/json;charset=utf-8",
};

const receipts = [];
for (const id of docIds) {
  const res = await fetch(
    `https://api.moysklad.ru/api/remap/1.2/entity/retaildemand/${id}?expand=positions,positions.assortment`,
    { headers },
  );
  if (!res.ok) {
    receipts.push({ id, error: res.status });
    continue;
  }
  const d = await res.json();
  receipts.push({
    id,
    moment: d.moment,
    sum: d.sum / 100,
    paid: ((d.cashSum ?? 0) + (d.noCashSum ?? 0) + (d.qrSum ?? 0)) / 100,
    positions: (d.positions?.rows ?? []).map((p) => ({
      name: p.assortment?.name ?? "?",
      extId: p.assortment?.meta?.href?.split("/").pop() ?? null,
      qty: p.quantity,
      price: p.price / 100,
      // MoySklad keeps the applied discount as a fraction of the position price.
      discount: (p.discount ?? 0) / 100,
    })),
  });
}

let legit = 0;
let excess = 0;
const rows = [];
for (const r of receipts) {
  if (r.error) {
    rows.push([r.id, `HTTP ${r.error}`, "", "", "", ""]);
    continue;
  }
  for (const p of r.positions) {
    if (p.discount === 0) continue;
    const discMoney = Math.round(p.price * p.qty * p.discount);
    if (p.extId !== null && targets.has(p.extId)) legit += discMoney;
    else {
      excess += discMoney;
      rows.push([r.moment, p.name.slice(0, 45), `${p.qty}×${p.price}`, `${(p.discount * 100).toFixed(1)}%`, discMoney, "EXCESS"]);
    }
  }
}
console.table(rows);
console.log(`legit (targeted positions): ${legit.toFixed(2)} RUB`);
console.log(`EXCESS (non-targeted):      ${excess.toFixed(2)} RUB — lost revenue, do NOT patch receipts`);
