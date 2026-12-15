#!/usr/bin/env node
/**
 * Independent read-only cutover verifier (docs/operations/CUTOVER-2026-12.md).
 *
 * Unlike the in-app readiness endpoint this script re-implements every check
 * from scratch — its own HTTP walks, its own raw SQL — so a bug in the sync
 * or readiness code cannot hide a drift from itself. It NEVER writes:
 * HTTP is GET-only and Teyca is queried with the existing active instance
 * token (unlike the mirror it never POSTs /v1/authorization to create one);
 * SQL is SELECT-only.
 *
 * What it verifies per network (--tenant prohook|bunker|both):
 *   1. Teyca walk (prohook): full paged read of /v1/{token}/passes with the
 *      existing active token; meta.size is compared between pages — a
 *      changing sourceSize means the snapshot was taken from a moving source
 *      and is NEVER reported as clean. Source phones/bonuses are validated
 *      strictly (invalid phone, non-integer or negative bonus are flagged,
 *      not clamped like the mirror does). Cards are compared to
 *      members/accounts/external_refs: missing cards, stale mirror cards
 *      (extra), duplicate source cards, duplicate owners, owners with a
 *      different phone and per-member balance drift (sum of the member's
 *      source cards vs accounts.balance_points).
 *   2. MoySklad walk (both): full counterparty read (polite 429 backoff);
 *      invalid bonusPoints flagged. Bunker: bonusPoints is authoritative —
 *      per-link deltas vs Loya balances are mismatches. Both: duplicate
 *      msCounterpartyId links and members without a live link (their sales
 *      would be skipped by the poller) are exceptions. Stores walk: every
 *      non-archived MoySklad store must exist in stores.external_id,
 *      otherwise receipts are skipped as "store not mapped".
 *   3. Database invariants: accounts.balance = Σ ledger entries, ledger
 *      balance chain (after = before + points, no negatives), orphan entries
 *      and dangling related_entry_id, point lots = balance, orphan lots,
 *      dangling lot sources, expired lots still holding points, and failed
 *      outbox events (member.sync_moysklad, discount delivery).
 *
 * Output: one aggregate JSON on stdout WITHOUT PII (phones masked, names
 * omitted). --csv <path> additionally writes the full exception list
 * (contains phones/names — handle accordingly).
 *
 * Exit codes: 0 — every tenant clean; 2 (EXIT_ISSUES) — issues found or the
 * snapshot was unstable; 1 — operational error (missing env, API down).
 *
 * Usage:
 *   node --env-file=.env scripts/verify-cutover.mjs --tenant both
 *   node --env-file=.env scripts/verify-cutover.mjs prohook --csv exceptions.csv
 *
 * Env: DATABASE_URL, TEYCA_API_KEY_PROHOOK (+ TEYCA_TOKEN_IDENTIFIER_PROHOOK),
 * MOYSKLAD_TOKEN_PROHOOK / MOYSKLAD_TOKEN_BUNKER. Overrides for local runs:
 * TEYCA_API_URL, MOYSKLAD_API_URL.
 */
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

/** Exit code when issues were found or the source snapshot was unstable. */
export const EXIT_ISSUES = 2;

/* ============================ Pure helpers ============================ */

/** normalizePhone variant that returns null instead of throwing. */
export function normalizePhoneSafe(input) {
  if (typeof input !== "string") return null;
  const digits = input.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("7")) return digits;
  if (digits.length === 11 && digits.startsWith("8")) return `7${digits.slice(1)}`;
  if (digits.length === 10) return `7${digits}`;
  return null;
}

/**
 * Strict source-bonus classification: the verifier flags what the mirror
 * silently clamps (Math.trunc / Math.max(0, …)).
 */
export function classifyBonus(raw) {
  if (raw === null || raw === undefined) return { ok: true, value: 0 };
  let value;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && raw.trim() !== "") {
    value = Number(raw.trim());
  } else {
    return { ok: false, kind: "invalid" };
  }
  if (!Number.isFinite(value)) return { ok: false, kind: "invalid" };
  if (!Number.isInteger(value)) return { ok: false, kind: "nonInteger" };
  if (value < 0) return { ok: false, kind: "negative" };
  return { ok: true, value };
}

/** PII-safe phone rendering for the aggregate JSON: keeps the edges only. */
export function maskPhone(phone) {
  if (!phone) return "";
  return phone.length > 8 ? `${phone.slice(0, 4)}…${phone.slice(-4)}` : "***";
}

function memberName(member) {
  return [member.lastName, member.firstName].filter(Boolean).join(" ");
}

function exception(partial) {
  return {
    section: partial.section,
    tenant: partial.tenant,
    memberId: partial.memberId ?? null,
    phone: partial.phone ?? null,
    name: partial.name ?? null,
    sourceId: partial.sourceId ?? null,
    sourceValue: partial.sourceValue ?? null,
    loyValue: partial.loyValue ?? null,
    delta: partial.delta ?? null,
    details: partial.details ?? "",
  };
}

/* ========================== Teyca comparison ========================== */

/** Cards a member owns per external_refs (teycaBalances + legacy pair). */
function ownedTeycaCards(member) {
  const cards = new Map();
  for (const [userId, bonus] of Object.entries(member.teycaBalances ?? {})) {
    cards.set(userId, bonus);
  }
  if (member.legacyTeycaUserId && member.legacyTeycaBalance !== null) {
    cards.set(member.legacyTeycaUserId, member.legacyTeycaBalance);
  }
  return cards;
}

export function buildTeycaComparison({ tenant, passes, members }) {
  const exceptions = [];

  // 1. Validate source rows strictly — no mirror-style clamping.
  const sourceIds = new Set();
  const valid = [];
  let invalidPhone = 0;
  let invalidBonus = 0;
  for (const row of passes) {
    const userId = String(row.userId ?? "").trim();
    if (!userId) continue;
    sourceIds.add(userId);
    const phone = normalizePhoneSafe(row.phone);
    if (!phone) {
      invalidPhone += 1;
      exceptions.push(
        exception({
          section: "invalid_phone",
          tenant,
          phone: typeof row.phone === "string" ? row.phone : null,
          sourceId: userId,
          details: "некорректный телефон в источнике — зеркало такую карту пропускает",
        }),
      );
      continue;
    }
    const bonus = classifyBonus(row.bonusRaw);
    if (!bonus.ok) {
      invalidBonus += 1;
      exceptions.push(
        exception({
          section: "invalid_bonus",
          tenant,
          phone,
          sourceId: userId,
          details: `некорректный бонус в источнике (${bonus.kind}): ${String(row.bonusRaw)}`,
        }),
      );
      continue;
    }
    valid.push({
      userId,
      phone,
      bonus: bonus.value,
      firstName: row.firstName,
      lastName: row.lastName,
    });
  }

  // 2. Duplicate source cards: first occurrence wins for expectations.
  const uniqueById = new Map();
  let duplicateSource = 0;
  for (const row of valid) {
    const seen = uniqueById.get(row.userId);
    if (seen) {
      duplicateSource += 1;
      exceptions.push(
        exception({
          section: "duplicate_source",
          tenant,
          phone: row.phone,
          sourceId: row.userId,
          sourceValue: row.bonus,
          details: `карта встретилась в источнике повторно (первая: ${seen.bonus} бонусов) — требуется дедупликация в Тейке`,
        }),
      );
      continue;
    }
    uniqueById.set(row.userId, row);
  }

  // 3. Ownership map member → cards and card → members.
  const ownerByCard = new Map();
  const cardsByMember = new Map();
  for (const member of members) {
    const cards = ownedTeycaCards(member);
    cardsByMember.set(member.memberId, cards);
    for (const userId of cards.keys()) {
      const owners = ownerByCard.get(userId) ?? [];
      owners.push(member);
      ownerByCard.set(userId, owners);
    }
  }

  // 4. Link each unique valid source card to exactly one owner.
  let linked = 0;
  let missing = 0;
  let duplicateOwners = 0;
  let ownerMismatch = 0;
  let mirrorMismatch = 0;
  /** memberId → expected balance from source cards with a single owner. */
  const expectedByMember = new Map();
  for (const row of uniqueById.values()) {
    const owners = ownerByCard.get(row.userId) ?? [];
    if (owners.length === 0) {
      missing += 1;
      exceptions.push(
        exception({
          section: "missing_card",
          tenant,
          phone: row.phone,
          sourceId: row.userId,
          sourceValue: row.bonus,
          details: "карта источника не перенесена в Лою",
        }),
      );
      continue;
    }
    if (owners.length > 1) {
      duplicateOwners += 1;
      exceptions.push(
        exception({
          section: "duplicate_owner",
          tenant,
          phone: row.phone,
          sourceId: row.userId,
          sourceValue: row.bonus,
          details: `карта записана на нескольких участников: ${owners
            .map((owner) => owner.memberId)
            .join(", ")} — баланс по ней не сверяется`,
        }),
      );
      continue;
    }
    const owner = owners[0];
    linked += 1;
    if (owner.phone !== row.phone) {
      ownerMismatch += 1;
      exceptions.push(
        exception({
          section: "owner_mismatch",
          tenant,
          memberId: owner.memberId,
          phone: owner.phone,
          name: memberName(owner),
          sourceId: row.userId,
          sourceValue: row.bonus,
          // Masked even here: details reach the aggregate (PII-free) JSON.
          details: `карта привязана к участнику с другим телефоном (в источнике ${maskPhone(row.phone)})`,
        }),
      );
    }
    // Per-card mirror drift: the stored teycaBalances[userId] must equal the
    // source bonus — an account that happens to match does NOT hide a stale
    // mirrored card value.
    const stored = (cardsByMember.get(owner.memberId) ?? new Map()).get(
      row.userId,
    );
    if (stored !== undefined && stored !== row.bonus) {
      mirrorMismatch += 1;
      exceptions.push(
        exception({
          section: "mirror_value_mismatch",
          tenant,
          memberId: owner.memberId,
          phone: owner.phone,
          name: memberName(owner),
          sourceId: row.userId,
          sourceValue: row.bonus,
          loyValue: stored,
          delta: row.bonus - stored,
          details: "сохранённое значение teycaBalances ≠ бонусу источника — повторите синк",
        }),
      );
    }
    expectedByMember.set(
      owner.memberId,
      (expectedByMember.get(owner.memberId) ?? 0) + row.bonus,
    );
  }

  // 5. Balance drift: Σ source cards of the member vs accounts.balance_points.
  let balanceMismatch = 0;
  for (const member of members) {
    const expected = expectedByMember.get(member.memberId);
    if (expected === undefined) continue; // owns no uniquely-linked source card
    if (member.balancePoints === null) continue; // no account — own blocker
    if (expected === member.balancePoints) continue;
    balanceMismatch += 1;
    exceptions.push(
      exception({
        section: "balance_mismatch",
        tenant,
        memberId: member.memberId,
        phone: member.phone,
        name: memberName(member),
        sourceValue: expected,
        loyValue: member.balancePoints,
        delta: expected - member.balancePoints,
        details: "Σ карт источника участника ≠ баланс счёта",
      }),
    );
  }

  // 6. Stale mirror cards: owned refs absent from the source walk.
  let extra = 0;
  for (const member of members) {
    for (const [userId, mirrorBonus] of cardsByMember.get(member.memberId) ?? []) {
      if (sourceIds.has(userId)) continue;
      extra += 1;
      exceptions.push(
        exception({
          section: "extra_card",
          tenant,
          memberId: member.memberId,
          phone: member.phone,
          name: memberName(member),
          sourceId: userId,
          loyValue: mirrorBonus,
          details: "зеркало хранит карту, которой нет в источнике — разобрать staleCardsRemoved",
        }),
      );
    }
  }

  let sourceBonusSum = 0;
  for (const row of uniqueById.values()) sourceBonusSum += row.bonus;

  return {
    exceptions,
    totals: {
      sourceCards: passes.length,
      validCards: uniqueById.size,
      sourceBonusSum,
      linked,
      missing,
      extra,
      duplicateSource,
      duplicateOwners,
      ownerMismatch,
      mirrorMismatch,
      balanceMismatch,
      invalidPhone,
      invalidBonus,
    },
  };
}

/* ========================= MoySklad comparison ========================= */

export function buildLinkComparison({ tenant, msRows, members, compareBalances }) {
  const exceptions = [];

  // 1. Validate source bonuses strictly.
  const okById = new Map();
  let invalidBonus = 0;
  for (const row of msRows) {
    const bonus = classifyBonus(row.bonusRaw);
    if (!bonus.ok) {
      invalidBonus += 1;
      exceptions.push(
        exception({
          section: "invalid_bonus",
          tenant,
          sourceId: row.id,
          details: `некорректный bonusPoints контрагента (${bonus.kind}): ${String(row.bonusRaw)}`,
        }),
      );
      continue;
    }
    okById.set(row.id, { ...row, bonusPoints: bonus.value });
  }

  // 2. Duplicate links: several members on one msCounterpartyId.
  const membersByMsId = new Map();
  for (const member of members) {
    if (!member.msCounterpartyId) continue;
    const group = membersByMsId.get(member.msCounterpartyId) ?? [];
    group.push(member);
    membersByMsId.set(member.msCounterpartyId, group);
  }
  const duplicatedMemberIds = new Set();
  const duplicateMsIds = new Set();
  let duplicates = 0;
  for (const [msId, group] of membersByMsId) {
    if (group.length < 2) continue;
    duplicates += 1;
    duplicateMsIds.add(msId);
    for (const member of group) duplicatedMemberIds.add(member.memberId);
    exceptions.push(
      exception({
        section: "duplicate_ms_link",
        tenant,
        sourceId: msId,
        details: `контрагент связан с несколькими участниками: ${group
          .map((member) => member.memberId)
          .join(", ")} — разобрать вручную`,
      }),
    );
  }

  // 3. Linked rows + members without a live link.
  let linked = 0;
  let balanceMismatch = 0;
  let unlinkedMembers = 0;
  const linkedMsIds = new Set();
  for (const member of members) {
    if (duplicatedMemberIds.has(member.memberId)) continue;
    const ms = member.msCounterpartyId ? okById.get(member.msCounterpartyId) : undefined;
    if (!ms) {
      unlinkedMembers += 1;
      exceptions.push(
        exception({
          section: "unlinked_member",
          tenant,
          memberId: member.memberId,
          phone: member.phone,
          name: memberName(member),
          loyValue: member.balancePoints,
          sourceId: member.msCounterpartyId || null,
          details: member.msCounterpartyId
            ? "связь указывает на отсутствующего контрагента — продажи участника пропускаются"
            : "участник без msCounterpartyId — его продажи не начислятся (нужен backfill)",
        }),
      );
      continue;
    }
    linked += 1;
    linkedMsIds.add(ms.id);
    if (!compareBalances) continue;
    if (member.balancePoints === null) continue; // no account — own blocker
    const delta = ms.bonusPoints - member.balancePoints;
    if (delta === 0) continue;
    balanceMismatch += 1;
    exceptions.push(
      exception({
        section: "balance_mismatch",
        tenant,
        memberId: member.memberId,
        phone: member.phone,
        name: memberName(member),
        sourceId: ms.id,
        sourceValue: ms.bonusPoints,
        loyValue: member.balancePoints,
        delta,
        details: "bonusPoints контрагента ≠ баланс счёта",
      }),
    );
  }

  // 4. Counterparties without a link, nonzero bonusPoints (authoritative side only).
  let unlinkedMs = 0;
  if (compareBalances) {
    for (const ms of okById.values()) {
      if (linkedMsIds.has(ms.id) || duplicateMsIds.has(ms.id)) continue;
      if (ms.bonusPoints === 0) continue;
      unlinkedMs += 1;
      exceptions.push(
        exception({
          section: "unlinked_counterparty",
          tenant,
          sourceId: ms.id,
          sourceValue: ms.bonusPoints,
          details: "контрагент без связи в Лое с ненулевым bonusPoints — прогнать link",
        }),
      );
    }
  }

  return {
    exceptions,
    totals: {
      sourceRows: msRows.length,
      linked,
      balanceMismatch,
      duplicates,
      unlinkedMembers,
      unlinkedMs,
      invalidBonus,
    },
  };
}

/* ================================ Stores =============================== */

export function buildStoresCheck({ msStores, mappedIds }) {
  const check = { moyskladTotal: 0, skippedArchived: 0, mapped: 0, unmapped: [] };
  for (const store of msStores) {
    check.moyskladTotal += 1;
    if (store.archived) {
      check.skippedArchived += 1;
      continue;
    }
    if (mappedIds.has(store.id)) {
      check.mapped += 1;
      continue;
    }
    check.unmapped.push({ id: store.id, name: store.name?.trim() || store.id });
  }
  return check;
}

/* ================================ Summary ============================== */

export function finalizeTenant({ slug, teyca, ms, stores, ledger, outbox, sourceSize, membersWithoutAccount = 0 }) {
  const blockers = [];
  let issues = 0;

  if (sourceSize.changed) {
    issues += 1;
    blockers.push(
      `Нестабильный снапшот источника: sourceSize менялся между страницами (${sourceSize.first} → ${sourceSize.final}) — повторите сверку на замороженном источнике`,
    );
  }
  if (membersWithoutAccount > 0) {
    issues += membersWithoutAccount;
    blockers.push(
      `Участники без счёта (accounts): ${membersWithoutAccount} — разорвана пара members↔accounts, разберите до переключения`,
    );
  }
  if (teyca) {
    issues += teyca.exceptions.length;
    const t = teyca.totals;
    const parts = [];
    if (t.missing) parts.push(`нет в Лое: ${t.missing}`);
    if (t.extra) parts.push(`лишние в зеркале: ${t.extra}`);
    if (t.duplicateSource) parts.push(`дубли в источнике: ${t.duplicateSource}`);
    if (t.duplicateOwners) parts.push(`несколько владельцев: ${t.duplicateOwners}`);
    if (t.ownerMismatch) parts.push(`владелец с другим телефоном: ${t.ownerMismatch}`);
    if (t.mirrorMismatch) parts.push(`зеркало ≠ источнику: ${t.mirrorMismatch}`);
    if (t.balanceMismatch) parts.push(`баланс ≠ источнику: ${t.balanceMismatch}`);
    if (t.invalidPhone) parts.push(`некорректный телефон: ${t.invalidPhone}`);
    if (t.invalidBonus) parts.push(`некорректный бонус: ${t.invalidBonus}`);
    if (parts.length > 0) {
      blockers.push(`Сверка с Тейкой: ${parts.join(", ")}`);
    }
  }
  if (ms) {
    issues += ms.exceptions.length;
    const t = ms.totals;
    const parts = [];
    if (t.balanceMismatch) parts.push(`баланс ≠ bonusPoints: ${t.balanceMismatch}`);
    if (t.duplicates) parts.push(`дубли связей msCounterpartyId: ${t.duplicates}`);
    if (t.unlinkedMembers) parts.push(`участники без живой связи: ${t.unlinkedMembers}`);
    if (t.unlinkedMs) parts.push(`контрагенты без связи (bonusPoints≠0): ${t.unlinkedMs}`);
    if (t.invalidBonus) parts.push(`некорректный bonusPoints: ${t.invalidBonus}`);
    if (parts.length > 0) {
      blockers.push(`Сверка с МойСклад: ${parts.join(", ")}`);
    }
  }
  if (stores && stores.unmapped.length > 0) {
    issues += stores.unmapped.length;
    blockers.push(
      `Склады МойСклад без маппинга в stores: ${stores.unmapped
        .map((store) => store.name)
        .slice(0, 5)
        .join(", ")} — чеки с них будут пропущены, запустите POST /v1/moysklad/stores/sync`,
    );
  }
  const ledgerIssues =
    ledger.balanceMismatch +
    ledger.chainViolations +
    ledger.negativeBalance +
    ledger.lotsMismatch +
    ledger.orphanEntries +
    ledger.orphanRelated +
    ledger.orphanLots +
    ledger.danglingLotSource +
    ledger.expiredLotsWithPoints;
  if (ledgerIssues > 0) {
    issues += ledgerIssues;
    const parts = [];
    if (ledger.balanceMismatch) parts.push(`баланс ≠ Σ проводок: ${ledger.balanceMismatch}`);
    if (ledger.chainViolations) parts.push(`разрывы цепочки balance_after=before+points: ${ledger.chainViolations}`);
    if (ledger.negativeBalance) parts.push(`отрицательные balance_before/after: ${ledger.negativeBalance}`);
    if (ledger.lotsMismatch) parts.push(`баланс ≠ Σ лотов: ${ledger.lotsMismatch}`);
    if (ledger.orphanEntries) parts.push(`проводки без счёта: ${ledger.orphanEntries}`);
    if (ledger.orphanRelated) parts.push(`висячие related_entry_id: ${ledger.orphanRelated}`);
    if (ledger.orphanLots) parts.push(`лоты без счёта: ${ledger.orphanLots}`);
    if (ledger.danglingLotSource) parts.push(`лоты с висячим source_entry_id: ${ledger.danglingLotSource}`);
    if (ledger.expiredLotsWithPoints) parts.push(`expired-лоты с остатком: ${ledger.expiredLotsWithPoints}`);
    blockers.push(`Ledger: ${parts.join(", ")}`);
  }
  if (outbox.failed > 0) {
    issues += outbox.failed;
    const byType = Object.entries(outbox.byType)
      .map(([type, count]) => `${type}: ${count}`)
      .join(", ");
    blockers.push(`Failed outbox-события: ${outbox.failed}${byType ? ` (${byType})` : ""}`);
  }

  return {
    slug,
    clean: issues === 0,
    issues,
    blockers,
    sourceSize,
    membersWithoutAccount,
    teyca: teyca ? teyca.totals : null,
    moysklad: ms ? ms.totals : null,
    stores: stores ?? null,
    ledger,
    outbox,
  };
}

export function exitCodeFor(tenants) {
  return tenants.every((tenant) => tenant.clean) ? 0 : EXIT_ISSUES;
}

/* ================================= CSV ================================= */

function csvCell(value) {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

export function buildExceptionsCsv(exceptions) {
  const header =
    "section,tenant,memberId,phone,name,sourceId,sourceValue,loyValue,delta,details";
  const rows = exceptions.map((row) =>
    [
      row.section,
      row.tenant,
      row.memberId,
      row.phone,
      row.name,
      row.sourceId,
      row.sourceValue,
      row.loyValue,
      row.delta,
      row.details,
    ]
      .map(csvCell)
      .join(","),
  );
  return [header, ...rows].join("\n") + "\n";
}

/* ============================ HTTP: retries =========================== */

/** Transient statuses worth retrying: rate limit and gateway/server hiccups. */
export function isRetryableStatus(status) {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

/**
 * Capped exponential backoff with full-range jitter: 2s·2^attempt (max 60s)
 * scaled into [0.5, 1.0] — retries never grow past the cap and parallel
 * walkers do not retry in lockstep.
 */
export function retryDelayMs(attempt, random = Math.random) {
  const capped = Math.min(60_000, 2_000 * 2 ** attempt);
  return Math.round(capped * (0.5 + 0.5 * random()));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Bounded GET-only retry wrapper. Retries transient statuses (429/5xx) and
 * network errors up to maxAttempts total tries; permanent statuses (4xx) are
 * returned immediately for the caller to handle. The final error names the
 * label, the URL, the attempt count and the last failure — an unattended
 * run must say WHERE it gave up (e.g. "MoySklad failed after 5 attempts at
 * …/entity/counterparty?offset=85800: HTTP 502").
 */
export async function fetchWithRetries(url, init = {}, options = {}) {
  const {
    fetchImpl = fetch,
    sleep = defaultSleep,
    maxAttempts = 5,
    random = Math.random,
    label = "GET",
    errorUrl = url,
  } = options;
  let lastFailure = "unknown error";
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) await sleep(retryDelayMs(attempt - 1, random));
    let response = null;
    try {
      // GET-only: no method/body is ever forwarded to the wire.
      response = await fetchImpl(url, { headers: init.headers });
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
      continue;
    }
    if (!isRetryableStatus(response.status)) return response;
    lastFailure = `HTTP ${response.status}`;
  }
  throw new Error(
    `${label} failed after ${maxAttempts} attempts at ${errorUrl}: ${lastFailure}`,
  );
}

/** Masks the instance token in /v1/{token}/… paths — errors never leak it. */
export function sanitizeTeycaPath(path) {
  return path.replace(/^(\/v1\/)[^/]+(\/)/, "$1***$2");
}

/* ============================ HTTP: Teyca ============================ */

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    // Throw — never process.exit: callers' finally blocks (DB cleanup) and
    // buffered stdout must survive the failure.
    throw new Error(`Missing ${name} — set it in the environment or .env`);
  }
  return value;
}

async function teycaCall(base, key, path) {
  const safePath = sanitizeTeycaPath(path);
  const response = await fetchWithRetries(
    `${base}${path}`,
    { headers: { Authorization: key } },
    { label: "Teyca", errorUrl: `${base}${safePath}` },
  );
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    throw new Error(
      `Teyca API HTTP ${response.status} at ${safePath}: ${text.slice(0, 120)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Teyca API returned non-JSON at ${safePath}`);
  }
}

/**
 * Existing ACTIVE instance token only. Unlike the mirror this never POSTs
 * /v1/authorization: a read-only verifier must not mutate the Teyca account.
 */
async function teycaActiveToken(base, key, identifier) {
  const list = await teycaCall(base, key, "/v1/authorization");
  const tokens = Array.isArray(list.tokens) ? list.tokens : [];
  const mine = tokens.find(
    (entry) => entry.identifier === identifier && entry.status !== false && entry.token,
  );
  if (!mine) {
    throw new Error(
      `Нет активного токена Тейки с identifier "${identifier}" — верификатор не создаёт токены. ` +
        "Сначала должен отработать зеркальный синк.",
    );
  }
  return mine.token;
}

function newSourceWatch() {
  return { first: null, final: null, changed: false };
}

function trackSourceSize(watch, size) {
  if (typeof size !== "number" || !Number.isFinite(size)) return;
  if (watch.first === null) {
    watch.first = size;
  } else if (size !== watch.first) {
    watch.changed = true;
  }
  watch.final = size;
}

/** Full paged walk; bonuses stay raw — validation happens in pure code. */
async function teycaWalk(base, key, token, watch) {
  const passes = [];
  const limit = 100;
  let nextReport = PROGRESS_STEP;
  for (let offset = 0; ; offset += limit) {
    const json = await teycaCall(
      base,
      key,
      `/v1/${token}/passes?limit=${limit}&offset=${offset}`,
    );
    const meta = json.meta ?? {};
    trackSourceSize(watch, typeof meta.size === "number" ? meta.size : undefined);
    const rows = Array.isArray(json.passes) ? json.passes : [];
    if (rows.length === 0) break;
    for (const entry of rows) {
      const userId = entry.user_id;
      if (typeof userId !== "number" && typeof userId !== "string") continue;
      passes.push({
        userId: String(userId).trim(),
        phone: typeof entry.phone === "string" ? entry.phone.trim() : "",
        bonusRaw: entry.bonus,
        firstName: typeof entry.first_name === "string" ? entry.first_name.trim() : null,
        lastName: typeof entry.last_name === "string" ? entry.last_name.trim() : null,
      });
    }
    if (passes.length >= nextReport) {
      console.error(`  … Тейка: прочитано ${passes.length}`);
      nextReport += PROGRESS_STEP;
    }
    if (rows.length < limit) break;
  }
  console.error(`Тейка: всего прочитано ${passes.length}`);
  return passes;
}

/* =========================== HTTP: MoySklad =========================== */

/** Progress is reported every PROGRESS_STEP rows, not every 100-row page. */
const PROGRESS_STEP = 10_000;

function msHeaders(msToken) {
  return {
    Authorization: `Bearer ${msToken}`,
    // МойСклад отклоняет br/zstd Accept-Encoding (undici, Node 24).
    "Accept-Encoding": "gzip",
  };
}

/** All counterparties: [{id, name, phone, bonusRaw}] — bonusPoints NOT sanitized. */
async function readCounterparties(msApi, msToken, watch) {
  const rows = [];
  const limit = 100;
  let nextReport = PROGRESS_STEP;
  for (let offset = 0; ; offset += limit) {
    const url = `${msApi}/entity/counterparty?limit=${limit}&offset=${offset}`;
    const response = await fetchWithRetries(url, {
      headers: msHeaders(msToken),
      label: "MoySklad",
    });
    if (!response.ok) {
      throw new Error(`MoySklad API ${response.status} at offset ${offset}`);
    }
    const body = await response.json();
    trackSourceSize(watch, body.meta?.size);
    const page = body.rows ?? [];
    if (page.length === 0) break;
    for (const row of page) {
      rows.push({
        id: row.id,
        name: String(row.name ?? "").trim(),
        phone: String(row.actualMobilePhone ?? row.phone ?? "").trim(),
        bonusRaw: row.bonusPoints,
      });
    }
    if (rows.length >= nextReport) {
      console.error(`  … МойСклад: прочитано контрагентов ${rows.length}`);
      nextReport += PROGRESS_STEP;
    }
    if (page.length < limit) break;
  }
  console.error(`МойСклад: всего прочитано контрагентов ${rows.length}`);
  return rows;
}

async function readStores(msApi, msToken) {
  const rows = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const url = `${msApi}/entity/store?limit=${limit}&offset=${offset}`;
    const response = await fetchWithRetries(url, {
      headers: msHeaders(msToken),
      label: "MoySklad",
    });
    if (!response.ok) {
      throw new Error(`MoySklad API ${response.status} (stores) at offset ${offset}`);
    }
    const body = await response.json();
    const page = body.rows ?? [];
    if (page.length === 0) break;
    for (const row of page) {
      rows.push({
        id: row.id,
        name: String(row.name ?? "").trim(),
        archived: Boolean(row.archived),
      });
    }
    if (page.length < limit) break;
  }
  return rows;
}

/* ================================ SQL ================================= */

async function readTenants(sql, slugs) {
  return sql`
    select id, slug from tenants
    where slug = any(${slugs}) and status = 'active'
  `;
}

async function readMembers(sql, tenantId) {
  // LEFT JOIN: a member whose account row is missing must surface as a
  // blocking finding (membersWithoutAccount), not silently drop out.
  const rows = await sql`
    select m.id as member_id, m.phone, m.first_name, m.last_name,
           m.external_refs, a.balance_points
    from members m
    left join accounts a on a.member_id = m.id
    where m.tenant_id = ${tenantId}
  `;
  return rows.map((row) => {
    const refs = row.external_refs ?? {};
    const teycaBalances =
      refs.teycaBalances && typeof refs.teycaBalances === "object"
        ? refs.teycaBalances
        : {};
    return {
      memberId: row.member_id,
      phone: row.phone,
      firstName: row.first_name,
      lastName: row.last_name,
      balancePoints: row.balance_points ?? null,
      teycaBalances,
      legacyTeycaUserId:
        typeof refs.teycaUserId === "string" && "teycaBalance" in refs
          ? refs.teycaUserId
          : null,
      legacyTeycaBalance:
        "teycaBalance" in refs ? Number(refs.teycaBalance ?? 0) : null,
      msCounterpartyId:
        typeof refs.msCounterpartyId === "string" ? refs.msCounterpartyId : null,
    };
  });
}

async function readMappedStoreIds(sql, tenantId) {
  const rows = await sql`
    select external_id from stores
    where tenant_id = ${tenantId} and external_id is not null
  `;
  return new Set(rows.map((row) => String(row.external_id)));
}

async function readLedgerCounts(sql, tenantId) {
  const [balance] = await sql`
    select count(*)::int as checked,
           count(*) filter (where a.balance_points <> coalesce(le.s, 0))::int as mismatch
    from accounts a
    left join (
      select account_id, sum(points) as s from ledger_entries group by account_id
    ) le on le.account_id = a.id
    where a.tenant_id = ${tenantId}
  `;
  const [chain] = await sql`
    select count(*) filter (where balance_after <> balance_before + points)::int as violations,
           count(*) filter (where balance_before < 0 or balance_after < 0)::int as negative
    from ledger_entries
    where tenant_id = ${tenantId}
  `;
  const [orphanEntries] = await sql`
    select count(*)::int as count
    from ledger_entries le
    where le.tenant_id = ${tenantId}
      and not exists (select 1 from accounts a where a.id = le.account_id)
  `;
  const [orphanRelated] = await sql`
    select count(*)::int as count
    from ledger_entries le
    where le.tenant_id = ${tenantId}
      and le.related_entry_id is not null
      and not exists (select 1 from ledger_entries p where p.id = le.related_entry_id)
  `;
  const [lotsMismatch] = await sql`
    select count(*)::int as count
    from accounts a
    left join (
      select account_id, sum(remaining_points) as s
      from point_lots where status = 'active' group by account_id
    ) l on l.account_id = a.id
    where a.tenant_id = ${tenantId}
      and a.balance_points <> coalesce(l.s, 0)
  `;
  const [lots] = await sql`
    select count(*) filter (
             where not exists (select 1 from accounts a where a.id = pl.account_id)
           )::int as orphan_lots,
           count(*) filter (
             where pl.source_entry_id is not null
               and not exists (select 1 from ledger_entries le where le.id = pl.source_entry_id)
           )::int as dangling_source,
           count(*) filter (
             where pl.status = 'expired' and pl.remaining_points <> 0
           )::int as expired_with_points
    from point_lots pl
    where pl.tenant_id = ${tenantId}
  `;
  return {
    accountsChecked: balance?.checked ?? 0,
    balanceMismatch: balance?.mismatch ?? 0,
    chainViolations: chain?.violations ?? 0,
    negativeBalance: chain?.negative ?? 0,
    lotsMismatch: lotsMismatch?.count ?? 0,
    orphanEntries: orphanEntries?.count ?? 0,
    orphanRelated: orphanRelated?.count ?? 0,
    orphanLots: lots?.orphan_lots ?? 0,
    danglingLotSource: lots?.dangling_source ?? 0,
    expiredLotsWithPoints: lots?.expired_with_points ?? 0,
  };
}

async function readOutboxCounts(sql, tenantId) {
  const rows = await sql`
    select event_type, count(*)::int as count
    from outbox_events
    where status = 'failed' and payload->>'tenantId' = ${tenantId}
    group by event_type
  `;
  const byType = {};
  let failed = 0;
  for (const row of rows) {
    byType[row.event_type] = row.count;
    failed += row.count;
  }
  return { failed, byType };
}

/* ============================== JSON out ============================== */

const SAMPLE_LIMIT = 100;

/** PII-free sample view: phones masked, names omitted entirely. */
export function maskedSamples(exceptions) {
  return exceptions.slice(0, SAMPLE_LIMIT).map((row) => ({
    section: row.section,
    memberId: row.memberId,
    phone: maskPhone(row.phone),
    sourceId: row.sourceId,
    sourceValue: row.sourceValue,
    loyValue: row.loyValue,
    delta: row.delta,
    details: row.details,
  }));
}

/* ================================= Main ================================ */

const TENANT_SLUGS = ["prohook", "bunker"];

function msTokenEnv(slug) {
  return `MOYSKLAD_TOKEN_${slug.toUpperCase().replace(/-/g, "_")}`;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: node --env-file=.env scripts/verify-cutover.mjs " +
        "[--tenant prohook|bunker|both] [--csv exceptions.csv]\n" +
        "Read-only verifier: GET-only HTTP, SELECT-only SQL. Exit 0 clean, 2 issues, 1 error.",
    );
    return;
  }
  const tenantArg =
    argValue(args, "--tenant") ??
    args.find((arg) => !arg.startsWith("-") && TENANT_SLUGS.includes(arg));
  const requested =
    !tenantArg || tenantArg === "both"
      ? TENANT_SLUGS
      : TENANT_SLUGS.filter((slug) => slug === tenantArg);
  if (requested.length === 0) {
    console.error(`Unknown tenant "${tenantArg}" — use prohook|bunker|both`);
    process.exitCode = 1;
    return;
  }
  const csvPath = argValue(args, "--csv");

  const TEYCA_BASE = process.env.TEYCA_API_URL ?? "https://api.teyca.ru";
  const MS_API =
    process.env.MOYSKLAD_API_URL ?? "https://api.moysklad.ru/api/remap/1.2";
  const sql = postgres(requireEnv("DATABASE_URL"), { max: 4 });

  try {
    const tenants = await readTenants(sql, requested);
    const bySlug = new Map(tenants.map((tenant) => [tenant.slug, tenant]));
    for (const slug of requested) {
      if (!bySlug.has(slug)) {
        console.error(`Tenant "${slug}" not found or not active`);
        process.exitCode = 1;
        return;
      }
    }

    const verifications = [];
    const exceptionsByTenant = new Map();
    for (const slug of requested) {
      const tenant = bySlug.get(slug);
      console.error(`— ${slug}: читаю членов, ledger и outbox из БД …`);
      const members = await readMembers(sql, tenant.id);
      const membersWithoutAccount = members.filter(
        (row) => row.balancePoints === null,
      ).length;
      const ledger = await readLedgerCounts(sql, tenant.id);
      const outbox = await readOutboxCounts(sql, tenant.id);
      const exceptions = [];

      // Teyca walk — the authoritative source for prohook only.
      let teyca = null;
      const teycaWatch = newSourceWatch();
      if (slug === "prohook") {
        const key = requireEnv("TEYCA_API_KEY_PROHOOK");
        const identifier =
          process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK?.trim() || "loyalty-prohook";
        console.error("— prohook: ищу существующий активный токен Тейки (без создания) …");
        const token = await teycaActiveToken(TEYCA_BASE, key, identifier);
        console.error("— prohook: полный обход карт Тейки …");
        const passes = await teycaWalk(TEYCA_BASE, key, token, teycaWatch);
        teyca = buildTeycaComparison({ tenant: slug, passes, members });
        exceptions.push(...teyca.exceptions);
      }

      // MoySklad walk — both networks (stores + counterparty coverage).
      const msToken = requireEnv(msTokenEnv(slug));
      const msWatch = newSourceWatch();
      console.error(`— ${slug}: полный обход контрагентов и складов МойСклад …`);
      const [msRows, msStores, mappedIds] = await Promise.all([
        readCounterparties(MS_API, msToken, msWatch),
        readStores(MS_API, msToken),
        readMappedStoreIds(sql, tenant.id),
      ]);
      const ms = buildLinkComparison({
        tenant: slug,
        msRows,
        members,
        // bonusPoints is authoritative only where it IS the legacy source.
        compareBalances: slug === "bunker",
      });
      const stores = buildStoresCheck({ tenant: slug, msStores, mappedIds });
      exceptions.push(...ms.exceptions);

      // The primary source watch gates the snapshot; a drifting secondary
      // walk also marks the snapshot unstable.
      const sourceSize =
        slug === "prohook"
          ? { ...teycaWatch, changed: teycaWatch.changed || msWatch.changed }
          : msWatch;

      verifications.push(
        finalizeTenant({ slug, teyca, ms, stores, ledger, outbox, sourceSize, membersWithoutAccount }),
      );
      exceptionsByTenant.set(slug, exceptions);
    }

    const report = {
      generatedAt: new Date().toISOString(),
      clean: verifications.every((tenant) => tenant.clean),
      exitCode: exitCodeFor(verifications),
      tenants: verifications.map((tenant) => {
        const exceptions = exceptionsByTenant.get(tenant.slug) ?? [];
        return {
          ...tenant,
          exceptionsTotal: exceptions.length,
          exceptionsTruncated: Math.max(0, exceptions.length - SAMPLE_LIMIT),
          exceptionSamples: maskedSamples(exceptions),
        };
      }),
    };
    console.log(JSON.stringify(report, null, 2));

    if (csvPath) {
      const all = requested.flatMap((slug) => exceptionsByTenant.get(slug) ?? []);
      await writeFile(csvPath, buildExceptionsCsv(all), "utf8");
      console.error(`CSV с исключениями (содержит ПДн): ${csvPath}`);
    }

    // process.exitCode, never process.exit(): buffered stdout (the JSON
    // report) must flush completely and the finally below must run.
    process.exitCode = report.exitCode;
  } finally {
    await sql.end();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
