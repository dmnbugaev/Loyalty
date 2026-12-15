#!/usr/bin/env node
/**
 * Applies a human-reviewed Teyca exception mapping userId → phone → acceptedBonus.
 *
 * Required workflow (ProHook only):
 *   node --env-file=.env scripts/remediate-teyca-exceptions.mjs \
 *     --csv reviewed.csv --plan teyca-remediation-plan.json
 *   # review the plan, then:
 *   LOYALTY_ADMIN_LOGIN=... LOYALTY_ADMIN_PASSWORD=... \
 *     node --env-file=.env scripts/remediate-teyca-exceptions.mjs \
 *     --csv reviewed.csv --plan teyca-remediation-plan.json --apply
 *
 * CSV headers: userId,phone,acceptedBonus,reviewed. Only reviewed=yes/true/1
 * rows are eligible. Apply requires a successful dry-run artifact with the
 * same CSV hash and the same current ProHook member/account/mirror snapshot.
 * Any malformed, unreviewed, duplicated or conflicting row blocks ALL writes.
 *
 * Points are never updated in PostgreSQL by this script. Each current row is
 * sent to POST /v1/teyca/remediations, where the account lock, ledger
 * savepoint, expected-balance precondition, mirror, operation journal and
 * audit share one transaction. Completed operations are replayed by ID after
 * a lost response; a later reviewed snapshot receives a distinct ID.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

export const EXIT_ISSUES = 2;
const MAX_POINTS = 2_147_483_647;

/* -------------------------- CSV and pure plan -------------------------- */

function parseCsv(text) {
  const input = text.replace(/^\uFEFF/, '');
  const records = [];
  let record = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let recordLine = 1;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
      if (char === '\n') line += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      record.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      record.push(cell);
      if (record.some((value) => value.trim() !== '')) {
        records.push({ line: recordLine, cells: record });
      }
      record = [];
      cell = '';
      line += 1;
      recordLine = line;
    } else {
      cell += char;
    }
  }
  if (quoted) throw new Error('Invalid CSV: unclosed quoted cell');
  record.push(cell);
  if (record.some((value) => value.trim() !== '')) {
    records.push({ line: recordLine, cells: record });
  }
  return records;
}

export function normalizeReviewedPhone(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('7')) return digits;
  if (digits.length === 11 && digits.startsWith('8'))
    return `7${digits.slice(1)}`;
  if (digits.length === 10) return `7${digits}`;
  return null;
}

function parseAcceptedBonus(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const bonus = Number(text);
  return Number.isSafeInteger(bonus) && bonus <= MAX_POINTS ? bonus : null;
}

export function parseReviewedCsv(csvText) {
  const records = parseCsv(csvText);
  if (records.length === 0)
    throw new Error('Invalid CSV: required header is missing');
  const headers = records[0].cells.map((value) => value.trim());
  const requiredHeaders = ['userId', 'phone', 'acceptedBonus', 'reviewed'];
  const missingHeaders = requiredHeaders.filter(
    (name) => !headers.includes(name),
  );
  if (missingHeaders.length > 0) {
    throw new Error(
      `Invalid CSV: missing ${missingHeaders.join(', ')} header(s)`,
    );
  }
  return records.slice(1).map(({ line, cells }) => {
    const get = (name) => String(cells[headers.indexOf(name)] ?? '').trim();
    const userId = get('userId');
    const phone = normalizeReviewedPhone(get('phone'));
    const acceptedBonus = parseAcceptedBonus(get('acceptedBonus'));
    const reviewed = ['yes', 'true', '1'].includes(
      get('reviewed').toLowerCase(),
    );
    const issues = [];
    if (!userId) issues.push('invalid_user_id');
    if (!phone) issues.push('invalid_phone');
    if (acceptedBonus === null) issues.push('invalid_bonus');
    if (!reviewed) issues.push('review_required');
    return {
      line,
      userId,
      phone: phone ?? get('phone'),
      acceptedBonus,
      reviewed,
      issues,
    };
  });
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

function hash(value) {
  return createHash('sha256')
    .update(
      typeof value === 'string' ? value : JSON.stringify(canonical(value)),
    )
    .digest('hex');
}

function timestamp(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function readMirror(externalRefs) {
  const refs =
    externalRefs && typeof externalRefs === 'object' ? externalRefs : {};
  const result = {};
  if (
    refs.teycaBalances &&
    typeof refs.teycaBalances === 'object' &&
    !Array.isArray(refs.teycaBalances)
  ) {
    Object.assign(result, refs.teycaBalances);
  } else if (
    typeof refs.teycaUserId === 'string' &&
    typeof refs.teycaBalance === 'number'
  ) {
    result[refs.teycaUserId] = refs.teycaBalance;
  }
  for (const [userId, bonus] of Object.entries(result)) {
    if (!Number.isInteger(bonus) || bonus < 0 || bonus > MAX_POINTS) {
      throw new Error(`Invalid existing Teyca mirror for ${userId}`);
    }
  }
  return { mirror: result, legacy: Object.hasOwn(refs, 'teycaBalance') };
}

function mirrorSum(mirror) {
  return Object.values(mirror).reduce((sum, bonus) => sum + bonus, 0);
}

export function buildRemediationPlan({
  csvText,
  tenantSlug = 'prohook',
  members,
}) {
  const rows = parseReviewedCsv(csvText);
  const globalIssues = [];
  if (tenantSlug !== 'prohook') globalIssues.push('invalid_tenant');
  if (rows.length === 0) globalIssues.push('empty_csv');

  const byPhone = new Map(members.map((row) => [row.phone, row]));
  const cardOwners = new Map();
  const mirrors = new Map();
  try {
    for (const row of members) {
      const parsed = readMirror(row.external_refs);
      mirrors.set(row.member_id, parsed);
      for (const userId of Object.keys(parsed.mirror)) {
        const owners = cardOwners.get(userId) ?? new Set();
        owners.add(row.member_id);
        cardOwners.set(userId, owners);
      }
    }
  } catch {
    globalIssues.push('invalid_existing_mirror');
  }

  const seen = new Set();
  const duplicates = new Set();
  for (const row of rows) {
    if (seen.has(row.userId)) duplicates.add(row.userId);
    seen.add(row.userId);
  }
  if (duplicates.size > 0) globalIssues.push('duplicate_user_id');

  const working = new Map();
  const plannedRows = rows.map((input) => {
    const issues = [...input.issues];
    if (duplicates.has(input.userId)) issues.push('duplicate_user_id');
    const phoneMember = byPhone.get(input.phone);
    const owners = [...(cardOwners.get(input.userId) ?? [])];
    if (
      owners.length > 1 ||
      owners.some((memberId) => memberId !== phoneMember?.member_id)
    ) {
      issues.push('ownership_conflict');
    }
    if (
      phoneMember?.member_status !== undefined &&
      phoneMember.member_status !== 'active'
    ) {
      issues.push('blocked_member');
    }
    if (phoneMember?.account_id && phoneMember.account_status !== 'active') {
      issues.push('blocked_account');
    }

    const key = phoneMember?.member_id ?? `new:${input.phone}`;
    if (!working.has(key)) {
      const parsed = phoneMember
        ? mirrors.get(phoneMember.member_id)
        : { mirror: {}, legacy: false };
      working.set(key, {
        mirror: { ...parsed?.mirror },
        balance: phoneMember?.balance_points ?? 0,
      });
    }
    const state = working.get(key);
    const mirrorBefore = { ...state.mirror };
    const externalRefsBefore = canonical(
      working.get(`${key}:refs`) ??
        phoneMember?.external_refs ?? {
          teycaUserId: input.userId,
          teycaBalances: {},
        },
    );
    const acceptedBonus = input.acceptedBonus ?? 0;
    const mirrorAfter = { ...state.mirror, [input.userId]: acceptedBonus };
    const targetBalance = mirrorSum(mirrorAfter);
    const balanceBefore = state.balance;
    const mirrorChanged =
      mirrors.get(phoneMember?.member_id)?.legacy === true ||
      mirrorBefore[input.userId] !== acceptedBonus;
    const result = {
      line: input.line,
      userId: input.userId,
      phone: input.phone,
      acceptedBonus: input.acceptedBonus,
      reviewed: input.reviewed,
      memberId: phoneMember?.member_id ?? null,
      accountId: phoneMember?.account_id ?? null,
      createMember: !phoneMember,
      createAccount: !phoneMember?.account_id,
      balanceBefore,
      targetBalance,
      delta: targetBalance - balanceBefore,
      mirrorBefore,
      mirrorAfter,
      mirrorChanged,
      externalRefsBefore,
      accountUpdatedAt: timestamp(phoneMember?.account_updated_at),
      issues: [...new Set(issues)],
    };
    if (result.issues.length === 0) {
      state.mirror = mirrorAfter;
      state.balance = targetBalance;
      const refs = {
        ...externalRefsBefore,
        teycaBalances: mirrorAfter,
      };
      delete refs.teycaBalance;
      working.set(`${key}:refs`, refs);
    }
    return result;
  });

  const sourceSnapshot = members
    .map((row) => ({
      memberId: row.member_id,
      phone: row.phone,
      externalRefs: row.external_refs ?? {},
      memberStatus: row.member_status,
      memberUpdatedAt: timestamp(row.member_updated_at),
      accountId: row.account_id,
      accountStatus: row.account_status,
      balancePoints: row.balance_points,
      accountUpdatedAt: timestamp(row.account_updated_at),
    }))
    .sort((a, b) => a.memberId.localeCompare(b.memberId));
  const rowIssues = plannedRows.flatMap((row) => row.issues);
  const issues = [...new Set([...globalIssues, ...rowIssues])];
  return {
    version: 1,
    dryRun: true,
    tenantSlug,
    inputHash: hash(csvText),
    sourceFingerprint: hash(sourceSnapshot),
    applyEligible: issues.length === 0 && plannedRows.length > 0,
    issues,
    rows: plannedRows,
  };
}

export function assertApplyAllowed(dryRun, current) {
  if (!dryRun?.dryRun || !current?.dryRun) {
    throw new Error('A successful dry-run artifact is required before apply');
  }
  if (!dryRun.applyEligible || !current.applyEligible) {
    throw new Error(
      'Apply is not eligible: unreviewed, malformed or conflicting data',
    );
  }
  if (
    dryRun.tenantSlug !== 'prohook' ||
    current.tenantSlug !== dryRun.tenantSlug
  ) {
    throw new Error('Apply is restricted to the ProHook dry-run scope');
  }
  if (dryRun.inputHash !== current.inputHash) {
    throw new Error('Reviewed CSV changed after the dry-run');
  }
  if (dryRun.sourceFingerprint !== current.sourceFingerprint) {
    throw new Error(
      'Teyca remediation source changed after the dry-run; repeat dry-run',
    );
  }
}

export function remediationIdempotencyKey(tenantSlug, row) {
  const digest = hash({
    tenantSlug,
    memberId: row.memberId,
    userId: row.userId,
    acceptedBonus: row.acceptedBonus,
    delta: row.delta,
    targetBalance: row.targetBalance,
    accountUpdatedAt: row.accountUpdatedAt ?? null,
  }).slice(0, 24);
  return `teyca-remediate:${row.memberId}:${digest}`;
}

/* ------------------------------ DB reads ------------------------------ */

async function tenantId(sql, tenantSlug) {
  const [tenant] = await sql`select id from tenants where slug = ${tenantSlug}`;
  if (!tenant) throw new Error(`Unknown tenant ${tenantSlug}`);
  return tenant.id;
}

async function readMembers(sql, tenantSlug) {
  return sql`
    select m.id as member_id, m.phone, m.external_refs,
           m.status as member_status, m.updated_at as member_updated_at,
           a.id as account_id, a.status as account_status,
           coalesce(a.balance_points, 0) as balance_points,
           a.updated_at as account_updated_at
    from members m
    join tenants t on t.id = m.tenant_id
    left join accounts a on a.member_id = m.id
    where t.slug = ${tenantSlug}
    order by m.id`;
}

export async function dryRunRemediation({
  sql,
  csvText,
  tenantSlug = 'prohook',
}) {
  const [id, members] = await Promise.all([
    tenantId(sql, tenantSlug),
    readMembers(sql, tenantSlug),
  ]);
  return {
    ...buildRemediationPlan({ csvText, tenantSlug, members }),
    tenantId: id,
  };
}

/* --------------------------- Guarded apply --------------------------- */

export function remediationOperationId(plan, row, index) {
  return `teyca-op-${hash({
    tenantSlug: plan.tenantSlug,
    tenantId: plan.tenantId ?? null,
    inputHash: plan.inputHash,
    sourceFingerprint: plan.sourceFingerprint,
    index,
    userId: row.userId,
    phone: row.phone,
    acceptedBonus: row.acceptedBonus,
  }).slice(0, 32)}`;
}

function operationPayload(plan, row, index, operationId) {
  return {
    tenantId: plan.tenantId,
    operationId,
    idempotencyKey: `teyca-remediate:${operationId}`,
    inputHash: plan.inputHash,
    userId: row.userId,
    phone: row.phone,
    acceptedBonus: row.acceptedBonus,
    memberId: row.memberId,
    createMember: row.createMember,
    expectedBalance: row.balanceBefore,
    targetBalance: row.targetBalance,
    delta: row.delta,
    expectedExternalRefs: row.externalRefsBefore,
    mirrorAfter: row.mirrorAfter,
  };
}

async function completedOperation(apiUrl, adminToken, fetchImpl, operationId) {
  const response = await fetchImpl(
    `${apiUrl}/v1/teyca/remediations/${operationId}`,
    { headers: { Authorization: `Bearer ${adminToken}` } },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Could not read remediation ${operationId}: HTTP ${response.status} ${body.slice(0, 200)}`,
    );
  }
  return response.json();
}

async function executeOperation(apiUrl, adminToken, fetchImpl, payload) {
  const response = await fetchImpl(`${apiUrl}/v1/teyca/remediations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Remediation ${payload.operationId} failed: HTTP ${response.status} ${body.slice(0, 200)}`,
    );
  }
  return response.json();
}

function samePendingOperation(original, current) {
  const fields = [
    'userId',
    'phone',
    'acceptedBonus',
    'balanceBefore',
    'targetBalance',
    'delta',
    'mirrorBefore',
    'mirrorAfter',
    'externalRefsBefore',
  ];
  return fields.every(
    (field) =>
      JSON.stringify(canonical(original[field])) ===
      JSON.stringify(canonical(current[field])),
  );
}

function localNoop(row, operationId) {
  if (!row.memberId || !row.accountId) {
    throw new Error(`No-op remediation ${operationId} has no existing target`);
  }
  return {
    operationId,
    userId: row.userId,
    memberId: row.memberId,
    accountId: row.accountId,
    delta: 0,
    idempotencyKey: `teyca-remediate:${operationId}`,
    eventKey: null,
    status: 'noop',
    replayed: false,
  };
}

export async function applyRemediation({
  sql,
  csvText,
  plan,
  tenantSlug = 'prohook',
  apiUrl,
  adminToken,
  fetchImpl = fetch,
}) {
  const current = await dryRunRemediation({ sql, csvText, tenantSlug });
  if (!apiUrl || !adminToken) {
    throw new Error('Apply requires apiUrl and adminToken');
  }

  const sameSnapshot =
    plan.inputHash === current.inputHash &&
    plan.sourceFingerprint === current.sourceFingerprint;
  const recovered = new Map();
  let recoveryMode = false;
  if (!sameSnapshot) {
    // A committed operation survives a lost HTTP response. Replay it before
    // considering the now-stale source fingerprint; never recalculate its
    // original delta as zero.
    for (let index = 0; index < plan.rows.length; index += 1) {
      const operationId = remediationOperationId(plan, plan.rows[index], index);
      const result = await completedOperation(
        apiUrl,
        adminToken,
        fetchImpl,
        operationId,
      );
      if (result) recovered.set(operationId, result);
    }
    if (recovered.size === plan.rows.length && plan.rows.length > 0) {
      return plan.rows.map((row, index) =>
        recovered.get(remediationOperationId(plan, row, index)),
      );
    }
    if (recovered.size === 0) {
      assertApplyAllowed(plan, current);
    } else {
      recoveryMode = true;
      if (!plan.dryRun || !current.dryRun || !current.applyEligible) {
        throw new Error('Current reviewed data is not eligible for recovery');
      }
      if (plan.inputHash !== current.inputHash) {
        throw new Error('Reviewed CSV changed during recovery');
      }
      for (let index = 0; index < plan.rows.length; index += 1) {
        const operationId = remediationOperationId(
          plan,
          plan.rows[index],
          index,
        );
        if (recovered.has(operationId)) continue;
        if (
          !current.rows[index] ||
          !samePendingOperation(plan.rows[index], current.rows[index])
        ) {
          throw new Error(
            `source changed: pending operation ${operationId} no longer matches its reviewed snapshot`,
          );
        }
      }
    }
  } else {
    assertApplyAllowed(plan, current);
  }

  const results = [];
  // Financial data always comes from the freshly validated plan. The old
  // artifact contributes only operationIds during partial crash recovery.
  for (let index = 0; index < current.rows.length; index += 1) {
    const row = current.rows[index];
    const operationId = recoveryMode
      ? remediationOperationId(plan, plan.rows[index], index)
      : remediationOperationId(current, row, index);
    if (recovered.has(operationId)) {
      results.push(recovered.get(operationId));
      continue;
    }
    if (
      row.delta === 0 &&
      !row.mirrorChanged &&
      !row.createMember &&
      !row.createAccount
    ) {
      results.push(localNoop(row, operationId));
      continue;
    }
    results.push(
      await executeOperation(
        apiUrl,
        adminToken,
        fetchImpl,
        operationPayload(plan, row, index, operationId),
      ),
    );
  }
  return results;
}

/* -------------------------------- CLI -------------------------------- */

function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

async function login(apiUrl) {
  const response = await fetch(`${apiUrl}/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      login: requiredEnv('LOYALTY_ADMIN_LOGIN'),
      password: requiredEnv('LOYALTY_ADMIN_PASSWORD'),
    }),
  });
  if (!response.ok)
    throw new Error(`Admin login failed: HTTP ${response.status}`);
  return (await response.json()).accessToken;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const csvPath = argValue(args, '--csv');
  const planPath = argValue(args, '--plan');
  if (!csvPath || !planPath)
    throw new Error('Both --csv and --plan are required');
  const apiUrl =
    argValue(args, '--api') ??
    process.env.LOYALTY_API_URL ??
    'http://127.0.0.1:3100';
  const sql = postgres(requiredEnv('DATABASE_URL'), { max: 1 });
  try {
    const csvText = await readFile(csvPath, 'utf8');
    if (!apply) {
      const plan = await dryRunRemediation({ sql, csvText });
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
      console.log(`Dry-run plan: ${planPath}`);
      for (const row of plan.rows) {
        console.log(
          `${row.userId} → ${row.phone} → ${row.acceptedBonus ?? 'INVALID'}; ` +
            `delta ${row.delta}; ${row.issues.length ? row.issues.join(',') : 'reviewed'}`,
        );
      }
      if (!plan.applyEligible) {
        console.error(`Apply blocked: ${plan.issues.join(', ')}`);
        return EXIT_ISSUES;
      }
      console.log(
        'Dry-run OK. Review the artifact before --apply; no database writes were made.',
      );
      return 0;
    }

    const plan = JSON.parse(await readFile(planPath, 'utf8'));
    const adminToken = await login(apiUrl);
    // Authentication is required for both execution and operation replay.
    // applyRemediation owns fresh validation and stale-plan crash recovery;
    // rejecting a changed source here would make repeated --apply unusable.
    const results = await applyRemediation({
      sql,
      csvText,
      plan,
      apiUrl,
      adminToken,
    });
    for (const result of results) {
      console.log(
        `${result.userId}: ${result.status}; member ${result.memberId}; delta ${result.delta}`,
      );
    }
    console.log(`Remediation complete: ${results.length} reviewed rows.`);
    return 0;
  } finally {
    await sql.end();
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
