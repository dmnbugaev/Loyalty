#!/usr/bin/env node
/**
 * «Начисление баллов МСК» — перенос разовой кампании из Тейки (правка
 * маркетолога, 15.12.2026): 200 бонусов один раз за всё время участникам,
 * чья карта создана 28–29.09.2026, на момент отбора без покупок, без
 * «устройств» (в Лое ≈ без привязанного Telegram). Бонусы сгорают через
 * 90 дней после начисления.
 *
 * Это НЕ постоянная акция, а разовое начисление: условие отбора историческое
 * (карты того окна уже не создаются), поэтому аудитории-фильтры в движок
 * акций не вводились — кохорта считается SQL-запросом ниже.
 *
 * Требование маркетолога «при переносе учесть уже выданные бонусы»:
 *   - начисление идемпотентно по ключу moscow200:<memberId> — повторный
 *     прогон никогда не задвоит;
 *   - тем, кто получил 200 в Тейке (баланс пришёл зеркалом), начисление
 *     НЕ нужно — их передаёт исключающий список `--exclude-phones` (по одному
 *     телефону в строке; формат любой, нормализуется);
 *   - `--include-phones` сужает кохорту до перечисленных телефонов
 *     (точечный догон пропущенных).
 *
 * Кохорта (Europe/Moscow):
 *   created_at ∈ [2026-09-28 00:00 МСК, 2026-09-30 00:00 МСК)
 *   и нет покупок до 2026-09-30 12:32 МСК (момент отбора в Тейке;
 *   фильтр «Покупок от 0 до 0» оценивался на запуск 30.09.2026 12:32)
 *   и нет identity provider = 'telegram'.
 *
 * По умолчанию dry-run (отчёт); `--apply` логинится админом и проводит
 * POST /v1/ops/adjustments (points=200, expiresAt=+90 дней).
 *
 * Env: DATABASE_URL (кохорта), LOYALTY_API_URL (дефолт http://127.0.0.1:3100),
 * LOYALTY_ADMIN_LOGIN / LOYALTY_ADMIN_PASSWORD (для --apply),
 * TENANT_SLUG (дефолт prohook).
 *
 * Usage: node scripts/moscow200-accrual.mjs [--apply]
 *          [--exclude-phones phones.txt] [--include-phones phones.txt]
 */
import { readFile } from 'node:fs/promises';
import postgres from 'postgres';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const argValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const excludeFile = argValue('--exclude-phones');
const includeFile = argValue('--include-phones');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const POINTS = 200;
const TTL_DAYS = 90;
const CAMPAIGN = 'Начисление баллов МСК';
// Cohort window: 28.09.2026 00:00 MSK .. 30.09.2026 00:00 MSK exclusive.
const CREATED_FROM = '2026-09-27T21:00:00Z';
const CREATED_TO = '2026-09-29T21:00:00Z';
// Teyca evaluated the «0 purchases» filter at its start moment 30.09 12:32 MSK.
const CUTOFF = '2026-09-30T09:32:00Z';

function normalizePhone(input) {
  const digits = String(input).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('7')) return digits;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  if (digits.length === 10) return `7${digits}`;
  return null;
}

async function readPhoneList(file) {
  if (!file) return null;
  const text = await readFile(file, 'utf8');
  const phones = new Set();
  for (const line of text.split(/\r?\n/)) {
    const phone = normalizePhone(line);
    if (phone) phones.add(phone);
    else if (line.trim()) console.warn(`skip unparseable phone: ${line.trim()}`);
  }
  return phones;
}

const excluded = await readPhoneList(excludeFile);
const included = await readPhoneList(includeFile);

const sql = postgres(url, { max: 1 });
try {
  const cohort = await sql`
    select m.id, m.phone, m.card_number, m.created_at, a.id as account_id,
           (select count(*)::int from ledger_entries le
             where le.account_id = a.id and le.idempotency_key = ${'moscow200:'} || m.id) as already_granted
    from members m
    join accounts a on a.member_id = m.id
    where m.tenant_id = (select id from tenants where slug = ${process.env.TENANT_SLUG ?? 'prohook'})
      and m.created_at >= ${CREATED_FROM}::timestamptz
      and m.created_at < ${CREATED_TO}::timestamptz
      and not exists (
        select 1 from purchases p
        where p.member_id = m.id and p.purchased_at < ${CUTOFF}::timestamptz
      )
      and not exists (
        select 1 from member_identities i
        where i.member_id = m.id and i.provider = 'telegram'
      )
    order by m.created_at`;

  const inScope = cohort.filter((row) => {
    const phone = normalizePhone(row.phone);
    if (included && (!phone || !included.has(phone))) return false;
    if (excluded && phone && excluded.has(phone)) return false;
    return true;
  });
  const already = inScope.filter((row) => row.already_granted > 0);
  const todo = inScope.filter((row) => row.already_granted === 0);

  console.log(
    `Кохорта «${CAMPAIGN}»: карт создано 28–29.09.2026 без покупок и без Telegram: ${cohort.length}\n` +
      (excluded ? `исключено списком --exclude-phones: ${cohort.length - inScope.length}\n` : '') +
      (included ? `оставлено списком --include-phones: ${inScope.length}\n` : '') +
      `уже начислено ранее (идемпотентность): ${already.length}\n` +
      `к начислению: ${todo.length}${apply ? '' : ' (dry-run, записи нет)'}`,
  );
  for (const row of todo) {
    console.log(
      `  ${apply ? 'WOULD ACCRUE' : '→'} ${row.phone} (карта ${row.card_number ?? '—'}, создана ${row.created_at?.toISOString?.().slice(0, 10)})`,
    );
  }

  if (!apply) {
    console.log('\nDry-run. Для проведения: --apply (+ LOYALTY_ADMIN_LOGIN/PASSWORD).');
  } else {
    const apiUrl = process.env.LOYALTY_API_URL ?? 'http://127.0.0.1:3100';
    const loginName = process.env.LOYALTY_ADMIN_LOGIN;
    const password = process.env.LOYALTY_ADMIN_PASSWORD;
    if (!loginName || !password) {
      console.error('LOYALTY_ADMIN_LOGIN / LOYALTY_ADMIN_PASSWORD are not set');
      process.exit(1);
    }
    const loginResponse = await fetch(`${apiUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: loginName, password }),
    });
    if (!loginResponse.ok) throw new Error(`login failed: HTTP ${loginResponse.status}`);
    const token = (await loginResponse.json()).accessToken;

    const expiresAt = new Date(Date.now() + TTL_DAYS * 24 * 60 * 60 * 1000);
    let done = 0;
    let failed = 0;
    for (const row of todo) {
      const response = await fetch(`${apiUrl}/v1/ops/adjustments`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          memberId: row.id,
          points: POINTS,
          reason: `Акция «${CAMPAIGN}»: ${POINTS} бонусов за регистрацию карты 28–29.09.2026 (перенос из Тейки); сгорают через ${TTL_DAYS} дней`,
          idempotencyKey: `moscow200:${row.id}`,
          expiresAt: expiresAt.toISOString(),
        }),
      });
      if (response.ok) {
        done += 1;
      } else {
        failed += 1;
        console.error(`FAIL ${row.phone}: HTTP ${response.status} ${await response.text()}`);
      }
    }
    console.log(`\nПроведено: ${done}, ошибок: ${failed}. Сгорание: ${expiresAt.toISOString()}`);
  }
} finally {
  await sql.end();
}
