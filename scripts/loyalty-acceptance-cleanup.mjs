/**
 * Чистка после scripts/loyalty-acceptance.mjs (запуск на сервере):
 * обнуляет месячный оборот и баланс тестового покупателя 79964145002
 * компенсирующей append-only корректировкой.
 */
import { readFileSync } from "fs";
import postgres from "postgres";

const url = readFileSync(".env", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim();
const sql = postgres(url, { max: 1 });
const phone = "79964145002";

const [acc] = await sql`
  select id, balance_points from accounts
  where member_id = (select id from members where phone = ${phone})`;
console.log("BEFORE:", acc.balance_points);

// Месячный оборот тест-участника — мусор приёмочных прогонов.
await sql`
  delete from member_period_stats
  where member_id = (select id from members where phone = ${phone})`;

// Компенсирующая append-only корректировка до нуля. Идемпотентно: если
// корректировка уже есть (прошлый запуск упал после вставки), просто
// обнуляем баланс аккаунта.
const pts = -Number(acc.balance_points);
const [existing] = await sql`
  select id from ledger_entries
  where idempotency_key = 'acceptance-1812-cleanup' limit 1`;
if (pts !== 0 && !existing) {
  await sql`
    insert into ledger_entries
      (id, tenant_id, account_id, entry_type, points, balance_before, balance_after,
       source, reason, idempotency_key, created_at)
    values
      (gen_random_uuid(),
       (select tenant_id from accounts where id = ${acc.id}),
       ${acc.id}, 'adjustment', ${pts}, ${Number(acc.balance_points)}, 0,
       'admin_panel', 'Приёмка 18.12: возврат тестовых баллов',
       'acceptance-1812-cleanup', now())`;
}
await sql`update accounts set balance_points = 0 where id = ${acc.id}`;

const [after] = await sql`
  select balance_points from accounts where member_id = (select id from members where phone = ${phone})`;
console.log("AFTER:", after.balance_points);
await sql.end();
