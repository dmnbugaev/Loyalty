#!/usr/bin/env node
/**
 * Reconciles Bunker's MoySklad bonusPoints against Loya balances and
 * (with --apply) closes the delta via ops adjustments — the mini-cutover
 * step of docs/operations/CUTOVER-2026-12.md (section «Бункер»).
 *
 * What it does:
 *   1. Walks MoySklad counterparties (entity/counterparty, polite 429
 *      backoff) and reads each counterparty's bonusPoints.
 *   2. Joins Loya members by external_refs->>'msCounterpartyId' (the link
 *      written by the original import and the ADR 0014 push) and compares
 *      with accounts.balance_points.
 *   3. Prints a delta table + totals and writes a CSV; nonzero deltas are
 *      marked for fixing. Members/counterparties without a link are listed
 *      separately (they are NOT adjusted automatically).
 *   4. --apply: logs in as an admin and posts one POST /v1/ops/adjustments
 *      per nonzero delta (idempotent: after a successful run all deltas
 *      become zero, so re-running is safe).
 *
 * Usage:
 *   DATABASE_URL=... MOYSKLAD_TOKEN_BUNKER=... \
 *     node --env-file=.env scripts/reconcile-bunker-bonuspoints.mjs
 *   # apply: additionally LOYALTY_ADMIN_LOGIN / LOYALTY_ADMIN_PASSWORD,
 *   # optionally LOYALTY_API_URL (default http://127.0.0.1:3100)
 */
import { mkdir, writeFile } from "node:fs/promises";
import postgres from "postgres";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const TENANT_SLUG = argValue("--tenant") ?? "bunker";
const OUT_FILE =
  argValue("--out") ?? `reconcile-${TENANT_SLUG}-${new Date().toISOString().slice(0, 10)}.csv`;
const API_URL = argValue("--api") ?? process.env.LOYALTY_API_URL ?? "http://127.0.0.1:3100";
const ADJUST_REASON = "Досинк bonusPoints МойСклад перед переходом на РМК Лои";
/** POST /v1/ops/adjustments caps |points| at 1 000 000 per request. */
const MAX_ADJUSTMENT = 1_000_000;

function argValue(name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name} — set it in the environment or .env`);
    process.exit(1);
  }
  return value;
}

/* ------------------------------ MoySklad ------------------------------ */

const MS_TOKEN = requireEnv(`MOYSKLAD_TOKEN_${TENANT_SLUG.toUpperCase()}`);

/** Overridable for local dry-runs against a mock server. */
const MS_API = process.env.MOYSKLAD_API_URL ?? "https://api.moysklad.ru/api/remap/1.2";

async function msFetch(url) {
  const delays = [15_000, 30_000, 60_000];
  for (let rateAttempt = 0; ; rateAttempt += 1) {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${MS_TOKEN}`,
        // МойСклад отклоняет br/zstd Accept-Encoding (undici, Node 24).
        "Accept-Encoding": "gzip",
      },
    });
    if (response.status !== 429) return response;
    if (rateAttempt >= delays.length) {
      throw new Error(`MoySklad keeps returning 429 for ${url}`);
    }
    await new Promise((resolve) => setTimeout(resolve, delays[rateAttempt]));
  }
}

/** All counterparties: [{id, name, phone, bonusPoints}] (bonusPoints may be null). */
async function readCounterparties() {
  const rows = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const url =
      `${MS_API}/entity/counterparty` +
      `?limit=${limit}&offset=${offset}`;
    const response = await msFetch(url);
    if (!response.ok) {
      throw new Error(`MoySklad API ${response.status} at offset ${offset}`);
    }
    const body = await response.json();
    const page = body.rows ?? [];
    if (page.length === 0) break;
    for (const row of page) {
      const phone = String(row.actualMobilePhone ?? row.phone ?? "").trim();
      rows.push({
        id: row.id,
        name: String(row.name ?? "").trim(),
        phone,
        bonusPoints: Math.trunc(Number(row.bonusPoints ?? 0) || 0),
      });
    }
    process.stdout.write(`\rМойСклад: прочитано ${rows.length}`);
    if (page.length < limit) break;
  }
  process.stdout.write("\n");
  return rows;
}

/* ------------------------------ Loya ------------------------------ */

async function readMembers(sql) {
  return sql`
    select m.id as member_id, m.phone, m.first_name, m.last_name,
           m.external_refs->>'msCounterpartyId' as ms_id,
           a.balance_points
    from members m
    join tenants t on t.id = m.tenant_id
    join accounts a on a.member_id = m.id
    where t.slug = ${TENANT_SLUG}
  `;
}

/* ------------------------------ Report ------------------------------ */

async function login() {
  const loginName = requireEnv("LOYALTY_ADMIN_LOGIN");
  const password = requireEnv("LOYALTY_ADMIN_PASSWORD");
  const response = await fetch(`${API_URL}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: loginName, password }),
  });
  if (!response.ok) {
    throw new Error(`login failed: HTTP ${response.status}`);
  }
  return (await response.json()).accessToken;
}

async function applyAdjustment(token, memberId, points) {
  const response = await fetch(`${API_URL}/v1/ops/adjustments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ memberId, points, reason: ADJUST_REASON }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`adjustment for ${memberId} (${points}): HTTP ${response.status} ${body.slice(0, 200)}`);
  }
}

/* ------------------------------ Main ------------------------------ */

const DB_URL = requireEnv("DATABASE_URL");
const sql = postgres(DB_URL, { max: 1 });

try {
  console.log(`Сверка ${TENANT_SLUG}: МойСклад bonusPoints ↔ балансы Лои`);
  const [msRows, members] = await Promise.all([readCounterparties(), readMembers(sql)]);

  const byMsId = new Map(msRows.map((row) => [row.id, row]));
  const msIdByMember = new Map();
  const linked = [];
  const loyaUnlinked = [];
  for (const member of members) {
    if (member.ms_id && byMsId.has(member.ms_id)) {
      msIdByMember.set(member.member_id, member.ms_id);
      const ms = byMsId.get(member.ms_id);
      linked.push({
        memberId: member.member_id,
        phone: member.phone,
        name: [member.last_name, member.first_name].filter(Boolean).join(" "),
        msName: ms.name,
        msBonus: ms.bonusPoints,
        loyBalance: member.balance_points,
        delta: ms.bonusPoints - member.balance_points,
      });
    } else {
      loyaUnlinked.push(member);
    }
  }
  const linkedMsIds = new Set(msIdByMember.values());
  const msUnlinked = msRows.filter((row) => !linkedMsIds.has(row.id) && row.bonusPoints !== 0);

  const mismatched = linked.filter((row) => row.delta !== 0);
  const okCount = linked.length - mismatched.length;
  const msSum = linked.reduce((sum, row) => sum + row.msBonus, 0);
  const loySum = linked.reduce((sum, row) => sum + row.loyBalance, 0);

  console.log("");
  console.log(`Связано контрагентов: ${linked.length}, из них совпадает: ${okCount}, с дельтой: ${mismatched.length}`);
  console.log(`Без связи в Лое: ${loyaUnlinked.length}; без связи в МойСклад (bonusPoints≠0): ${msUnlinked.length}`);
  console.log(`Сумма МойСклад: ${msSum}, сумма Лои: ${loySum}, общая дельта: ${msSum - loySum}`);
  console.log("");

  if (mismatched.length > 0) {
    console.log("Дельты (memberId | телефон | имя | МойСклад | Лоя | дельта):");
    for (const row of mismatched.slice(0, 50)) {
      console.log(`  ${row.memberId} | ${row.phone} | ${row.name || row.msName} | ${row.msBonus} | ${row.loyBalance} | ${row.delta > 0 ? "+" : ""}${row.delta}`);
    }
    if (mismatched.length > 50) console.log(`  … и ещё ${mismatched.length - 50}`);
  }
  if (msUnlinked.length > 0) {
    console.log("");
    console.log("Контрагенты МойСклад без связи в Лое (пересоздайте link через /v1/moysklad/counterparties/link):");
    for (const row of msUnlinked.slice(0, 20)) {
      console.log(`  ${row.id} | ${row.phone || "без телефона"} | ${row.name} | ${row.bonusPoints}`);
    }
    if (msUnlinked.length > 20) console.log(`  … и ещё ${msUnlinked.length - 20}`);
  }

  // CSV of all mismatched rows.
  const csv = [
    "memberId,phone,name,msName,msBonus,loyBalance,delta",
    ...mismatched.map((row) =>
      [row.memberId, row.phone, row.name, row.msName, row.msBonus, row.loyBalance, row.delta]
        .map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`)
        .join(","),
    ),
  ].join("\n");
  await writeFile(OUT_FILE, csv + "\n", "utf8");
  console.log("");
  console.log(`CSV: ${OUT_FILE}`);

  if (!APPLY) {
    if (mismatched.length > 0) console.log("Dry-run: дельты НЕ закрыты. Запустите с --apply.");
    process.exit(0);
  }

  console.log("");
  console.log(`--apply: закрываю ${mismatched.length} дельт через ${API_URL} …`);
  const token = await login();
  let done = 0;
  for (const row of mismatched) {
    if (Math.abs(row.delta) > MAX_ADJUSTMENT) {
      console.warn(`  ! ${row.memberId}: дельта ${row.delta} больше лимита ${MAX_ADJUSTMENT} — закройте вручную`);
      continue;
    }
    await applyAdjustment(token, row.memberId, row.delta);
    done += 1;
    if (done % 25 === 0) console.log(`  … ${done}/${mismatched.length}`);
  }
  console.log(`Готово: закрыто ${done} дельт. Повторный запуск должен показать «с дельтой: 0».`);
} finally {
  await sql.end();
}
