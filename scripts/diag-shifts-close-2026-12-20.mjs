#!/usr/bin/env node
/**
 * Read-only follow-up: (1) when did retail shifts stop closing — compare
 * closed/open counts per store per day 12-20.12; (2) receipt-level drill
 * for the Stroiteley 84a drawer mystery: cash receipts on 17.12-18.12 with
 * moment/updated/sum/cash/card; (3) a cash-refund audit across both tenants
 * (returns paid in cash vs noCash — a cash refund recorded as card leaves
 * the drawer overstated).
 *
 * Usage: node --env-file=.env scripts/diag-shifts-close-2026-12-20.mjs
 */
const MS_BASE = 'https://api.moysklad.ru/api/remap/1.2';
const slugTokenEnv = { prohook: 'MOYSKLAD_TOKEN_PROHOOK', bunker: 'MOYSKLAD_TOKEN_BUNKER' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function msFetch(slug, path) {
  const token = process.env[slugTokenEnv[slug]];
  if (!token) throw new Error(`${slugTokenEnv[slug]} is not configured`);
  const url = `${MS_BASE}${path}`;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } });
    if (response.status === 429 || response.status >= 500) {
      await sleep(attempt * 2000);
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`MS GET ${path} -> HTTP ${response.status}: ${body.slice(0, 200)}`);
    }
    return response.json();
  }
  throw new Error(`MS GET ${path} -> retries exhausted`);
}

async function listAll(slug, entity, filter) {
  const rows = [];
  let offset = 0;
  for (;;) {
    const page = await msFetch(slug, `/entity/${entity}?offset=${offset}&limit=100${filter ? `&${filter}` : ''}`);
    rows.push(...(page.rows ?? []));
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return rows;
}

const money = (v) => (v === undefined || v === null ? '·' : (v / 100).toFixed(2));

async function shiftCloseTimeline(slug) {
  console.log(`\n===== ${slug}: shift close timeline =====`);
  const shifts = await listAll(slug, 'retailshift', 'filter=moment>=2026-12-10 00:00:00');
  const byStoreDay = new Map();
  for (const s of shifts) {
    const storeId = s.retailStore?.meta?.href?.split('/').pop() ?? '?';
    const day = s.moment.slice(0, 10);
    const key = `${storeId}|${day}`;
    const agg = byStoreDay.get(key) ?? { closed: 0, open: 0 };
    if (s.closed === true) agg.closed += 1;
    else agg.open += 1;
    byStoreDay.set(key, agg);
  }
  // Pivot: rows = day, columns = store ids (short)
  const storeIds = [...new Set([...byStoreDay.keys()].map((k) => k.split('|')[0]))];
  const days = [...new Set([...byStoreDay.keys()].map((k) => k.split('|')[1]))].sort();
  console.log(`stores: ${storeIds.length}, days: ${days.length}`);
  for (const day of days) {
    const line = storeIds.map((sid) => {
      const a = byStoreDay.get(`${sid}|${day}`);
      if (!a) return '  ·  ';
      return a.open === 0 ? ` C${a.closed} ` : ` O${a.open} `;
    }).join('');
    console.log(`${day} ${line}`);
  }
  console.log('legend: C<n> = closed shifts, O<n> = open shifts, · = no shift');
  return shifts;
}

async function stroiteleyDrill(slug, storeName) {
  console.log(`\n===== ${slug}: ${storeName} receipt drill 17-18.12 =====`);
  const demands = await listAll(
    slug,
    'retaildemand',
    `filter=moment>=2026-12-17 00:00:00;moment<=2026-12-19 00:00:00`,
  );
  const rows = demands.filter((d) => (d.retailStore?.meta?.href ?? '').includes(storeName) || d.retailStore?.name === storeName);
  const sorted = rows.sort((a, b) => a.moment.localeCompare(b.moment));
  for (const d of sorted) {
    const patched = new Date(d.updated) - new Date(d.moment) > 60_000 ? ' PATCHED' : '';
    console.log(
      `${d.moment.slice(5, 16)} | сумма ${money(d.sum)} | нал ${money(d.cashSum)} / безнал ${money(d.noCashSum)}` +
        ` | upd ${d.updated.slice(5, 16)}${patched} | ${d.name}`,
    );
  }
}

async function cashRefundAudit(slug) {
  console.log(`\n===== ${slug}: cash refunds where refund says noCash 16-19.12 =====`);
  const returns = await listAll(slug, 'retailsalesreturn', 'filter=moment>=2026-12-16 00:00:00;moment<=2026-12-20 00:00:00');
  for (const r of returns) {
    console.log(
      `${r.moment.slice(5, 16)} | сумма ${money(r.sum)} | нал ${money(r.cashSum)} / безнал ${money(r.noCashSum)} | ${r.name}`,
    );
  }
}

for (const slug of Object.keys(slugTokenEnv)) {
  try {
    await shiftCloseTimeline(slug);
  } catch (error) {
    console.error(`[${slug}] shift timeline ERROR: ${error.message}`);
  }
}
// Stroiteley 84a is prohook's retail store uuid 9216addf...
try {
  await stroiteleyDrill('prohook', '9216addf');
} catch (error) {
  console.error(`[stroiteley drill] ERROR: ${error.message}`);
}
for (const slug of Object.keys(slugTokenEnv)) {
  try {
    await cashRefundAudit(slug);
  } catch (error) {
    console.error(`[${slug}] refund audit ERROR: ${error.message}`);
  }
}
