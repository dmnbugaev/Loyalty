#!/usr/bin/env node
/**
 * Read-only: dump one retaildemand fully (positions, payments, attributes,
 * cashSplit) — used to see what patched receipt 09768 (Stroiteley 84a,
 * 17.12 09:36, updated 10:54) and the 13:46 manual-redemption receipt.
 *
 * Usage: node --env-file=.env scripts/diag-receipt-09768.mjs <msReceiptId> [...]
 */
const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
if (!token) throw new Error('MOYSKLAD_TOKEN_PROHOOK is not configured');

const ids = process.argv.slice(2);
for (const id of ids) {
  const response = await fetch(`${MS_BASE}/entity/retaildemand/${id}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
  });
  if (!response.ok) {
    console.log(`HTTP ${response.status} for ${id}`);
    continue;
  }
  const d = await response.json();
  const positionsResponse = await fetch(`${MS_BASE}/entity/retaildemand/${id}/positions`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' },
  });
  const positions = positionsResponse.ok ? (await positionsResponse.json()).rows ?? [] : [];
  console.log('='.repeat(80));
  console.log(`${d.name} | moment ${d.moment} | updated ${d.updated}`);
  console.log(`сумма ${d.sum / 100} | нал ${(d.cashSum ?? 0) / 100} / безнал ${(d.noCashSum ?? 0) / 100}`);
  for (const attr of d.attributes ?? []) {
    console.log(`attr ${attr.name}: ${JSON.stringify(attr.value).slice(0, 120)}`);
  }
  if (d.payments?.length) console.log(`payments: ${JSON.stringify(d.payments.map((p) => p.meta.href.split('/').pop()))}`);
  for (const p of positions) {
    console.log(
      `  pos: ${p.assortment?.name ?? '?'} | qty ${p.quantity} | price ${p.price / 100} | discount ${(p.discount ?? 0) * 100}% | vat ${p.vat} | итог ${(p.price * p.quantity * (1 - (p.discount ?? 0)) / 100).toFixed(2)}`,
    );
  }
}
