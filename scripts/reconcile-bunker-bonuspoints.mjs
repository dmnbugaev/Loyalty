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
 *   3. Safety rails before any correction:
 *      - duplicate msCounterpartyId links (several members on one
 *        counterparty) are detected, listed and EXCLUDED — with --apply
 *        they abort the whole run;
 *      - unlinked members/counterparties with a nonzero balance are
 *        counted explicitly on BOTH sides and never adjusted;
 *      - duplicates, unlinked nonzero balances or deltas beyond the API
 *        adjustment cap abort --apply BEFORE any write (planApply);
 *      - every exclusion is a row in the CSV (see the `section` column).
 *   4. Prints a delta table + totals and writes the CSV. A dry-run exits
 *      with EXIT_ISSUES (2) when deltas, duplicates or unlinked nonzero
 *      balances exist, so automation can gate on it.
 *   5. --apply: logs in as an admin and posts one POST /v1/ops/adjustments
 *      per nonzero delta with a deterministic snapshot-bound idempotency key
 *      (reconcile-ms:<tenant>:<memberId>:<delta>:<hash of
 *      accounts.updated_at>) — a concurrent or repeated --apply run over the
 *      same snapshot replays server-side instead of double-applying, while
 *      a delta that reappears after further points movements (which bump
 *      accounts.updated_at, not members.updated_at) is a new intent and
 *      gets a fresh key.
 *
 * Usage:
 *   DATABASE_URL=... MOYSKLAD_TOKEN_BUNKER=... \
 *     node --env-file=.env scripts/reconcile-bunker-bonuspoints.mjs
 *   # apply: additionally LOYALTY_ADMIN_LOGIN / LOYALTY_ADMIN_PASSWORD,
 *   # optionally LOYALTY_API_URL (default http://127.0.0.1:3100)
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

/** Dry-run exit code when deltas/duplicates/unlinked balances were found. */
export const EXIT_ISSUES = 2;

const ADJUST_REASON = "Досинк bonusPoints МойСклад перед переходом на РМК Лои";
/** POST /v1/ops/adjustments caps |points| at 1 000 000 per request. */
const MAX_ADJUSTMENT = 1_000_000;

/* ------------------------- Pure report logic ------------------------- */

/**
 * Joins MS counterparties with Loya members and splits the result into
 * linked rows, duplicate links, and both kinds of unlinked balances.
 * Pure — unit-tested in reconcile-bunker-bonuspoints.spec.ts.
 */
export function buildReport({ msRows, members }) {
  const byMsId = new Map(msRows.map((row) => [row.id, row]));

  // Duplicate msCounterpartyId links: two members pointing at one
  // counterparty would both be "corrected" to the same MS value — they are
  // excluded from linked rows and listed for manual resolution instead.
  const membersByMsId = new Map();
  for (const member of members) {
    if (!member.ms_id) continue;
    const group = membersByMsId.get(member.ms_id) ?? [];
    group.push(member);
    membersByMsId.set(member.ms_id, group);
  }
  const duplicates = [];
  const duplicatedMemberIds = new Set();
  for (const [msId, group] of membersByMsId) {
    if (group.length < 2) continue;
    for (const member of group) duplicatedMemberIds.add(member.member_id);
    duplicates.push({
      msId,
      members: group.map((member) => ({
        memberId: member.member_id,
        phone: member.phone,
        name: memberName(member),
        loyBalance: member.balance_points,
      })),
    });
  }

  const linked = [];
  const loyaUnlinked = [];
  for (const member of members) {
    if (duplicatedMemberIds.has(member.member_id)) continue;
    if (member.ms_id && byMsId.has(member.ms_id)) {
      const ms = byMsId.get(member.ms_id);
      linked.push({
        memberId: member.member_id,
        phone: member.phone,
        name: memberName(member),
        msId: member.ms_id,
        msName: ms.name,
        msBonus: ms.bonusPoints,
        loyBalance: member.balance_points,
        // Points movements bump accounts.updated_at — members.updated_at is
        // NOT touched by ledger writes, so it cannot anchor the snapshot.
        accountUpdatedAt: normalizeTimestamp(member.account_updated_at),
        delta: ms.bonusPoints - member.balance_points,
      });
    } else {
      loyaUnlinked.push({
        memberId: member.member_id,
        phone: member.phone,
        name: memberName(member),
        loyBalance: member.balance_points,
        hasMsRef: Boolean(member.ms_id),
      });
    }
  }
  const linkedMsIds = new Set(linked.map((row) => row.msId));
  // A counterparty referenced by a duplicate link is flagged via the
  // duplicate group itself — it is not "unlinked".
  const duplicateMsIds = new Set(duplicates.map((group) => group.msId));
  const msUnlinked = msRows.filter(
    (row) =>
      !linkedMsIds.has(row.id) &&
      !duplicateMsIds.has(row.id) &&
      row.bonusPoints !== 0,
  );
  const loyaUnlinkedNonzero = loyaUnlinked.filter(
    (row) => row.loyBalance !== 0,
  );

  const mismatched = linked.filter((row) => row.delta !== 0);
  return {
    linked,
    mismatched,
    duplicates,
    loyaUnlinked,
    loyaUnlinkedNonzero,
    msUnlinked,
    totals: {
      linkedCount: linked.length,
      okCount: linked.length - mismatched.length,
      msSum: linked.reduce((sum, row) => sum + row.msBonus, 0),
      loySum: linked.reduce((sum, row) => sum + row.loyBalance, 0),
    },
  };
}

/**
 * Issues that must block a silent "all good": nonzero deltas, members on a
 * duplicate link, and unlinked nonzero balances on either side.
 */
export function countBlockingIssues(report) {
  return report.mismatched.length + countApplyBlockers(report);
}

/** Unresolved exclusions that must prevent any --apply, even when deltas exist. */
export function countApplyBlockers(report) {
  return (
    report.duplicates.reduce((sum, group) => sum + group.members.length, 0) +
    report.loyaUnlinkedNonzero.length +
    report.msUnlinked.length +
    oversizedDeltas(report).length
  );
}

/** Deltas the API cannot close in one correction (|points| cap). */
function oversizedDeltas(report) {
  return report.mismatched.filter(
    (row) => Math.abs(row.delta) > MAX_ADJUSTMENT,
  );
}

/**
 * Preflight decision for --apply, taken BEFORE any write: unresolved
 * exclusions or an oversized delta abort the whole run with EXIT_ISSUES —
 * silently skipping an oversized delta and exiting 0 is exactly the failure
 * this guard exists to prevent.
 */
export function planApply(report) {
  const parts = [];
  const duplicatedMembers = report.duplicates.reduce(
    (sum, group) => sum + group.members.length,
    0,
  );
  if (duplicatedMembers > 0) {
    parts.push(`дубли связей: ${duplicatedMembers} участников`);
  }
  if (report.loyaUnlinkedNonzero.length > 0) {
    parts.push(
      `участники Лои без связи с балансом ≠ 0: ${report.loyaUnlinkedNonzero.length}`,
    );
  }
  if (report.msUnlinked.length > 0) {
    parts.push(`контрагенты МойСклад без связи (bonusPoints≠0): ${report.msUnlinked.length}`);
  }
  const oversized = oversizedDeltas(report);
  if (oversized.length > 0) {
    parts.push(
      `дельты сверх лимита ${MAX_ADJUSTMENT}: ${oversized
        .map((row) => row.memberId)
        .join(", ")}`,
    );
  }
  if (parts.length > 0) {
    return {
      action: "abort",
      exitCode: EXIT_ISSUES,
      reason:
        `--apply ОТМЕНЁН, коррекции НЕ выполнялись (${parts.join("; ")}). ` +
        "Разберите исключения вручную и повторите сверку.",
    };
  }
  if (report.mismatched.length === 0) return { action: "noop" };
  return { action: "apply" };
}

/**
 * One CSV, `section` column first: deltas AND every exclusion, so nothing
 * that was kept out of the auto-correction disappears from the report.
 */
export function buildCsv(report) {
  const header =
    "section,memberId,phone,name,msCounterpartyId,msBonus,loyBalance,delta";
  const rows = [];
  for (const row of report.mismatched) {
    rows.push([
      "mismatch",
      row.memberId,
      row.phone,
      row.name || row.msName,
      row.msId,
      row.msBonus,
      row.loyBalance,
      row.delta,
    ]);
  }
  for (const group of report.duplicates) {
    for (const member of group.members) {
      rows.push([
        "duplicate_link",
        member.memberId,
        member.phone,
        member.name,
        group.msId,
        "",
        member.loyBalance,
        "",
      ]);
    }
  }
  for (const row of report.loyaUnlinkedNonzero) {
    rows.push([
      "unlinked_loya",
      row.memberId,
      row.phone,
      row.name,
      row.hasMsRef ? "(stale ref)" : "",
      "",
      row.loyBalance,
      "",
    ]);
  }
  for (const row of report.msUnlinked) {
    rows.push([
      "unlinked_ms",
      "",
      row.phone,
      row.name,
      row.id,
      row.bonusPoints,
      "",
      "",
    ]);
  }
  const lines = [header, ...rows.map((row) => row.map(csvCell).join(","))];
  return lines.join("\n") + "\n";
}

/**
 * Deterministic idempotency key for one correction, bound to the account
 * snapshot: two --apply runs reading the same accounts.updated_at compute
 * the same key, so the second replays server-side instead of
 * double-applying. If points move and the balance later returns to the
 * same value (same delta again), accounts.updated_at has moved on — the
 * hash differs and the rerun is applied as the new correction it is.
 */
export function adjustmentIdempotencyKey(tenantSlug, row) {
  const snapshot = createHash("sha256")
    .update(
      JSON.stringify([row.memberId, row.delta, row.accountUpdatedAt ?? ""]),
    )
    .digest("hex")
    .slice(0, 12);
  return `reconcile-ms:${tenantSlug}:${row.memberId}:${row.delta}:${snapshot}`;
}

function normalizeTimestamp(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function memberName(member) {
  return [member.last_name, member.first_name].filter(Boolean).join(" ");
}

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

/* ------------------------------ MoySklad ------------------------------ */

function argValue(args, name) {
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

async function msFetch(msApi, msToken, url) {
  const delays = [15_000, 30_000, 60_000];
  for (let rateAttempt = 0; ; rateAttempt += 1) {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${msToken}`,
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
async function readCounterparties(msApi, msToken) {
  const rows = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const url = `${msApi}/entity/counterparty?limit=${limit}&offset=${offset}`;
    const response = await msFetch(msApi, msToken, url);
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

async function readMembers(sql, tenantSlug) {
  // a.updated_at anchors the snapshot hash: every ledger write bumps it,
  // while members.updated_at stays put when only the balance moves.
  return sql`
    select m.id as member_id, m.phone, m.first_name, m.last_name,
           m.external_refs->>'msCounterpartyId' as ms_id,
           a.updated_at as account_updated_at,
           a.balance_points
    from members m
    join tenants t on t.id = m.tenant_id
    join accounts a on a.member_id = m.id
    where t.slug = ${tenantSlug}
  `;
}

async function login(apiUrl) {
  const loginName = requireEnv("LOYALTY_ADMIN_LOGIN");
  const password = requireEnv("LOYALTY_ADMIN_PASSWORD");
  const response = await fetch(`${apiUrl}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login: loginName, password }),
  });
  if (!response.ok) {
    throw new Error(`login failed: HTTP ${response.status}`);
  }
  return (await response.json()).accessToken;
}

async function applyAdjustment(apiUrl, token, tenantSlug, row) {
  const response = await fetch(`${apiUrl}/v1/ops/adjustments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      memberId: row.memberId,
      points: row.delta,
      reason: ADJUST_REASON,
      idempotencyKey: adjustmentIdempotencyKey(tenantSlug, row),
    }),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `adjustment for ${row.memberId} (${row.delta}): HTTP ${response.status} ${body.slice(0, 200)}`,
    );
  }
}

/* ------------------------------ Report ------------------------------ */

function printReport(report) {
  const { totals } = report;
  const duplicatedMembers = report.duplicates.reduce(
    (sum, group) => sum + group.members.length,
    0,
  );
  console.log("");
  console.log(
    `Связано контрагентов: ${totals.linkedCount}, из них совпадает: ${totals.okCount}, с дельтой: ${report.mismatched.length}`,
  );
  console.log(
    `Дубли связей msCounterpartyId: ${report.duplicates.length} (участников: ${duplicatedMembers}) — из коррекций исключены`,
  );
  console.log(
    `Без связи в Лое: ${report.loyaUnlinked.length}, из них с ненулевым балансом: ${report.loyaUnlinkedNonzero.length}; ` +
      `без связи в МойСклад (bonusPoints≠0): ${report.msUnlinked.length}`,
  );
  console.log(
    `Сумма МойСклад: ${totals.msSum}, сумма Лои: ${totals.loySum}, общая дельта: ${totals.msSum - totals.loySum}`,
  );
  console.log("");

  if (report.mismatched.length > 0) {
    console.log("Дельты (memberId | телефон | имя | МойСклад | Лоя | дельта):");
    for (const row of report.mismatched.slice(0, 50)) {
      console.log(
        `  ${row.memberId} | ${row.phone} | ${row.name || row.msName} | ${row.msBonus} | ${row.loyBalance} | ${row.delta > 0 ? "+" : ""}${row.delta}`,
      );
    }
    if (report.mismatched.length > 50) {
      console.log(`  … и ещё ${report.mismatched.length - 50}`);
    }
  }
  if (report.duplicates.length > 0) {
    console.log("");
    console.log(
      "Дубли связей (несколько участников на один msCounterpartyId) — разберите вручную, коррекции по ним ЗАПРЕЩЕНЫ:",
    );
    for (const group of report.duplicates.slice(0, 20)) {
      const who = group.members
        .map((member) => `${member.memberId} (баланс ${member.loyBalance})`)
        .join(", ");
      console.log(`  ${group.msId} → ${who}`);
    }
    if (report.duplicates.length > 20) {
      console.log(`  … и ещё ${report.duplicates.length - 20}`);
    }
  }
  if (report.loyaUnlinkedNonzero.length > 0) {
    console.log("");
    console.log(
      "Участники Лои без живой связи с МойСклад, баланс ≠ 0 (автокоррекция не трогает):",
    );
    for (const row of report.loyaUnlinkedNonzero.slice(0, 20)) {
      console.log(
        `  ${row.memberId} | ${row.phone ?? "без телефона"} | ${row.name} | ${row.loyBalance}`,
      );
    }
    if (report.loyaUnlinkedNonzero.length > 20) {
      console.log(`  … и ещё ${report.loyaUnlinkedNonzero.length - 20}`);
    }
  }
  if (report.msUnlinked.length > 0) {
    console.log("");
    console.log(
      "Контрагенты МойСклад без связи в Лое (пересоздайте link через /v1/moysklad/counterparties/link):",
    );
    for (const row of report.msUnlinked.slice(0, 20)) {
      console.log(
        `  ${row.id} | ${row.phone || "без телефона"} | ${row.name} | ${row.bonusPoints}`,
      );
    }
    if (report.msUnlinked.length > 20) {
      console.log(`  … и ещё ${report.msUnlinked.length - 20}`);
    }
  }
}

/* ------------------------------ Main ------------------------------ */

async function main() {
  const args = process.argv.slice(2);
  const APPLY = args.includes("--apply");
  const TENANT_SLUG = argValue(args, "--tenant") ?? "bunker";
  const OUT_FILE =
    argValue(args, "--out") ??
    `reconcile-${TENANT_SLUG}-${new Date().toISOString().slice(0, 10)}.csv`;
  const API_URL =
    argValue(args, "--api") ??
    process.env.LOYALTY_API_URL ??
    "http://127.0.0.1:3100";

  const MS_TOKEN = requireEnv(`MOYSKLAD_TOKEN_${TENANT_SLUG.toUpperCase()}`);
  /** Overridable for local dry-runs against a mock server. */
  const MS_API =
    process.env.MOYSKLAD_API_URL ?? "https://api.moysklad.ru/api/remap/1.2";
  const DB_URL = requireEnv("DATABASE_URL");
  const sql = postgres(DB_URL, { max: 1 });

  try {
    console.log(`Сверка ${TENANT_SLUG}: МойСклад bonusPoints ↔ балансы Лои`);
    const [msRows, members] = await Promise.all([
      readCounterparties(MS_API, MS_TOKEN),
      readMembers(sql, TENANT_SLUG),
    ]);

    const report = buildReport({ msRows, members });
    printReport(report);

    await writeFile(OUT_FILE, buildCsv(report), "utf8");
    console.log("");
    console.log(`CSV: ${OUT_FILE}`);

    const issues = countBlockingIssues(report);
    if (!APPLY) {
      if (issues > 0) {
        console.log(
          `Dry-run: обнаружено проблем: ${issues} (дельты/дубли/несвязанные ненулевые балансы). ` +
            `Коррекции НЕ выполнены — разберите исключения и запустите с --apply.`,
        );
        process.exit(EXIT_ISSUES);
      }
      console.log("Dry-run: расхождений нет.");
      process.exit(0);
    }

    // Preflight BEFORE any write: unresolved exclusions or an oversized
    // delta abort the whole run with a nonzero exit — never a partial
    // apply that exits 0.
    const plan = planApply(report);
    if (plan.action === "abort") {
      console.error(plan.reason);
      process.exit(EXIT_ISSUES);
    }
    if (plan.action === "noop") {
      console.log("--apply: дельт нет, корректировать нечего.");
      process.exit(0);
    }

    console.log("");
    console.log(
      `--apply: закрываю ${report.mismatched.length} дельт через ${API_URL} …`,
    );
    const token = await login(API_URL);
    let done = 0;
    for (const row of report.mismatched) {
      await applyAdjustment(API_URL, token, TENANT_SLUG, row);
      done += 1;
      if (done % 25 === 0) console.log(`  … ${done}/${report.mismatched.length}`);
    }
    console.log(
      `Готово: закрыто ${done} дельт (идемпотентные ключи — повторный --apply безопасен). ` +
        "Независимый dry-run должен завершиться кодом 0 и показать «с дельтой: 0».",
    );
  } finally {
    await sql.end();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  await main();
}
