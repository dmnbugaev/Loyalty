#!/usr/bin/env node
/**
 * Lists MoySklad warehouses of both tenants with their archived flag —
 * the ground truth for «which stores are active in the accounting system».
 * Read-only; prints id, name, archived, and whether the store exists in
 * Loya's stores table. The ProHook account currently returns 403 (incident
 * 15.12) — the script reports that instead of failing.
 *
 * Usage: node scripts/list-moysklad-stores.mjs
 */
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

async function listWarehouses(slug, token) {
  if (!token) return { slug, error: 'token absent' };
  const warehouses = [];
  let offset = 0;
  for (;;) {
    const response = await fetch(
      `https://api.moysklad.ru/api/remap/1.2/entity/store?offset=${offset}&limit=100`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json;charset=utf-8' } },
    );
    if (!response.ok) {
      const body = (await response.text()).slice(0, 200).replace(/\s+/g, ' ');
      return { slug, error: `HTTP ${response.status}: ${body}` };
    }
    const page = await response.json();
    for (const row of page.rows ?? []) {
      warehouses.push({
        id: row.id,
        name: row.name,
        archived: Boolean(row.archived),
      });
    }
    offset += (page.meta?.limit ?? 100);
    if (offset >= (page.meta?.size ?? 0)) break;
  }
  return { slug, warehouses };
}

const sql = postgres(url, { max: 1 });
try {
  const tenants = await sql`select id, slug from tenants`;
  const loyaRows = await sql`
    select t.slug, s.external_id, s.name, s.status
    from stores s join tenants t on t.id = s.tenant_id
    where s.external_id is not null`;
  const loyaBySlug = new Map();
  for (const row of loyaRows) {
    const set = loyaBySlug.get(row.slug) ?? new Map();
    set.set(row.external_id, row);
    loyaBySlug.set(row.slug, set);
  }

  const prohook = await listWarehouses('prohook', process.env.MOYSKLAD_TOKEN_PROHOOK);
  console.log('=== prohook (МойСклад) ===');
  if (prohook.error) {
    console.log(`ERROR: ${prohook.error}`);
  } else {
    const loya = loyaBySlug.get('prohook') ?? new Map();
    for (const w of prohook.warehouses) {
      const inLoya = loya.get(w.id);
      console.log(
        `${w.archived ? '[archived]' : '[ACTIVE]  '} ${w.name} | loya: ${inLoya ? `${inLoya.name} (${inLoya.status})` : 'НЕТ СТРОКИ'}`,
      );
    }
    const active = prohook.warehouses.filter((w) => !w.archived);
    console.log(`итого в МойСклад: ${prohook.warehouses.length} складов, из них НЕархивированных: ${active.length}`);
  }

  const bunker = await listWarehouses('bunker', process.env.MOYSKLAD_TOKEN_BUNKER);
  console.log('=== bunker (МойСклад) ===');
  if (bunker.error) {
    console.log(`ERROR: ${bunker.error}`);
  } else {
    const loya = loyaBySlug.get('bunker') ?? new Map();
    for (const w of bunker.warehouses) {
      const inLoya = loya.get(w.id);
      console.log(
        `${w.archived ? '[archived]' : '[ACTIVE]  '} ${w.name} | loya: ${inLoya ? `${inLoya.name} (${inLoya.status})` : 'НЕТ СТРОКИ'}`,
      );
    }
    const active = bunker.warehouses.filter((w) => !w.archived);
    console.log(`итого в МойСклад: ${bunker.warehouses.length} складов, из них НЕархивированных: ${active.length}`);
  }
} finally {
  await sql.end();
}
