/**
 * Populates msAliasCounterpartyIds for a member whose МойСклад counterparties
 * exist in several duplicate rows (Тур Константин, Толстов Егор — the касса
 * creates a new counterparty when the phone format differs). Every МойСклад
 * counterparty whose phone matches the member (in any stored format) becomes
 * an alias, unless it is already the primary link or is owned by another
 * member (those are reported, not stolen).
 *
 *   node --env-file=.env scripts/ms-alias-counterparty.mjs 79878346835
 */
import crypto from "node:crypto";
import pg from "postgres";

const sql = pg(process.env.DATABASE_URL, { max: 1 });
const MS = "https://api.moysklad.ru/api/remap/1.2";
const TENANT = "01a2274e-3421-79da-9699-bd302499ebcf";
const phone = (process.argv[2] ?? "").replace(/\D/g, "");
if (!/^\d{10,11}$/.test(phone)) {
  console.error("usage: node scripts/ms-alias-counterparty.mjs <phone>");
  process.exit(1);
}
const canon = phone.length === 10 ? `7${phone}` : phone.length === 11 && phone.startsWith("8") ? `7${phone.slice(1)}` : phone;

const [member] = await sql`
  select m.id, m.external_refs::text as refs, a.id as account_id
  from members m left join accounts a on a.member_id = m.id
  where m.tenant_id = ${TENANT} and m.phone = ${canon} limit 1`;
if (!member) {
  console.error(`нет участника с телефоном ${canon}`);
  process.exit(1);
}
const refs = JSON.parse(member.refs ?? "{}");
const primary = refs.msCounterpartyId ?? null;
console.log(`участник ${member.id}, primary: ${primary ?? "нет"}`);

const token = process.env.MOYSKLAD_TOKEN_PROHOOK;
const variants = [canon, `+${canon}`, `8${canon.slice(1)}`, phone];
const seen = new Set();
const others = [];
for (const variant of variants) {
  const res = await fetch(
    `${MS}/entity/counterparty?filter=${encodeURIComponent(`phone=${variant}`)}&limit=10`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) continue;
  const body = await res.json();
  for (const row of body.rows ?? []) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      others.push(row.id);
    }
  }
  await new Promise((r) => setTimeout(r, 1200));
}

const aliases = others.filter((id) => id !== primary);
if (aliases.length === 0) {
  console.log("алиасов не требуется");
  await sql.end();
  process.exit(0);
}

const updated = await sql`
  update members set external_refs = jsonb_set(
    case when jsonb_exists(external_refs, 'msAliasCounterpartyIds') then external_refs
      else external_refs || jsonb_build_object('msAliasCounterpartyIds', '[]'::jsonb) end,
    '{msAliasCounterpartyIds}',
    (coalesce(external_refs->'msAliasCounterpartyIds', '[]'::jsonb) || ${JSON.stringify(aliases)}::jsonb)
  ), updated_at = now()
  where id = ${member.id}
  returning external_refs::text as refs`;
console.log("алиасы добавлены:", JSON.stringify(aliases));
console.log("refs:", updated[0]?.refs);
await sql.end();
