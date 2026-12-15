import { describe, expect, it } from 'vitest';
import {
  assertApplyAllowed,
  buildRemediationPlan,
  parseReviewedCsv,
  remediationIdempotencyKey,
  remediationOperationId,
  type RemediationMemberRow,
} from './remediate-teyca-exceptions.mjs';

const PHONE = '79271112233';
const OTHER_PHONE = '79271112244';
const CSV =
  'userId,phone,acceptedBonus,reviewed\n101,+7 927 111-22-33,500,yes\n';

function member(
  overrides: Partial<RemediationMemberRow> = {},
): RemediationMemberRow {
  return {
    member_id: 'member-a',
    phone: PHONE,
    external_refs: { teycaUserId: '101', teycaBalances: { '101': 400 } },
    member_status: 'active',
    member_updated_at: '2026-12-14T09:00:00.000Z',
    account_id: 'account-a',
    account_status: 'active',
    balance_points: 400,
    account_updated_at: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}

describe('reviewed CSV parsing', () => {
  it('normalizes phone and accepts a strict non-negative integer bonus', () => {
    expect(parseReviewedCsv(CSV)).toEqual([
      expect.objectContaining({
        line: 2,
        userId: '101',
        phone: PHONE,
        acceptedBonus: 500,
        reviewed: true,
        issues: [],
      }),
    ]);
  });

  it.each(['12oops', '12.5', '-1', '', ' ', '1e3', 'NaN'])(
    'keeps invalid acceptedBonus %j visible as a validation issue',
    (bonus) => {
      const [row] = parseReviewedCsv(
        `userId,phone,acceptedBonus,reviewed\n101,${PHONE},"${bonus}",yes\n`,
      );
      expect(row.acceptedBonus).toBeNull();
      expect(row.issues).toContain('invalid_bonus');
    },
  );

  it('requires explicit review and a valid phone', () => {
    const rows = parseReviewedCsv(
      'userId,phone,acceptedBonus,reviewed\n101,not-a-phone,500,no\n',
    );
    expect(rows[0].issues).toEqual(
      expect.arrayContaining(['invalid_phone', 'review_required']),
    );
    expect(rows[0].reviewed).toBe(false);
  });

  it('supports quoted CSV cells and rejects missing required headers', () => {
    expect(
      parseReviewedCsv(
        'userId,phone,acceptedBonus,reviewed\n"101","79271112233","500","yes"\n',
      ),
    ).toHaveLength(1);
    expect(() => parseReviewedCsv('userId,phone\n101,79271112233\n')).toThrow(
      /acceptedBonus.*reviewed|reviewed.*acceptedBonus/,
    );
  });
});

describe('remediation planning', () => {
  it('plans atomic member, account, ledger and mirror creation', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [],
    });
    expect(plan).toMatchObject({
      dryRun: true,
      applyEligible: true,
      issues: [],
    });
    expect(plan.rows[0]).toMatchObject({
      userId: '101',
      phone: PHONE,
      acceptedBonus: 500,
      memberId: null,
      accountId: null,
      createMember: true,
      createAccount: true,
      targetBalance: 500,
      delta: 500,
    });
    expect(plan.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('preserves sibling mirror balances and existing external refs', () => {
    const csv =
      'userId,phone,acceptedBonus,reviewed\n201,89271112233,200,yes\n';
    const plan = buildRemediationPlan({
      csvText: csv,
      tenantSlug: 'prohook',
      members: [member()],
    });
    expect(plan.applyEligible).toBe(true);
    expect(plan.rows[0]).toMatchObject({
      memberId: 'member-a',
      accountId: 'account-a',
      createMember: false,
      createAccount: false,
      targetBalance: 600,
      delta: 200,
      mirrorBefore: { '101': 400 },
      mirrorAfter: { '101': 400, '201': 200 },
    });
  });

  it('is a noop when the reviewed mirror and account already match', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [
        member({
          balance_points: 500,
          external_refs: { teycaBalances: { '101': 500 } },
        }),
      ],
    });
    expect(plan.rows[0]).toMatchObject({
      delta: 0,
      targetBalance: 500,
      mirrorChanged: false,
    });
    expect(plan.applyEligible).toBe(true);
  });

  it('plans creation of a missing account without creating a duplicate member', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [
        member({
          account_id: null,
          balance_points: 0,
          account_updated_at: null,
          external_refs: {},
        }),
      ],
    });
    expect(plan.rows[0]).toMatchObject({
      memberId: 'member-a',
      createMember: false,
      createAccount: true,
      delta: 500,
    });
  });

  it('blocks ownership moves and duplicate mirror owners instead of overwriting them', () => {
    const other = member({
      member_id: 'member-b',
      phone: OTHER_PHONE,
      account_id: 'account-b',
    });
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [other],
    });
    expect(plan.applyEligible).toBe(false);
    expect(plan.rows[0].issues).toContain('ownership_conflict');
    expect(() => assertApplyAllowed(plan, plan)).toThrow(
      /unreviewed|conflict|eligible/i,
    );
  });

  it('blocks duplicate CSV userId rows even when each row is reviewed', () => {
    const csv = `userId,phone,acceptedBonus,reviewed\n101,${PHONE},500,yes\n101,${PHONE},500,yes\n`;
    const plan = buildRemediationPlan({
      csvText: csv,
      tenantSlug: 'prohook',
      members: [],
    });
    expect(plan.applyEligible).toBe(false);
    expect(plan.issues).toContain('duplicate_user_id');
  });

  it('rejects every apply when any row is unreviewed or malformed', () => {
    const csv = `userId,phone,acceptedBonus,reviewed\n101,${PHONE},500,yes\n102,${OTHER_PHONE},25,no\n`;
    const plan = buildRemediationPlan({
      csvText: csv,
      tenantSlug: 'prohook',
      members: [],
    });
    expect(plan.applyEligible).toBe(false);
    expect(() => assertApplyAllowed(plan, plan)).toThrow();
  });

  it('requires a successful dry-run artifact', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [],
    });
    expect(() => assertApplyAllowed({ ...plan, dryRun: false }, plan)).toThrow(
      /dry-run/i,
    );
  });

  it('rejects CSV changes after the dry-run', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [],
    });
    const changed = buildRemediationPlan({
      csvText: CSV.replace(',500,', ',450,'),
      tenantSlug: 'prohook',
      members: [],
    });
    expect(() => assertApplyAllowed(plan, changed)).toThrow(/CSV/i);
  });

  it('rejects balance, mirror and ownership source changes after the dry-run', () => {
    const initial = [member()];
    const csv =
      'userId,phone,acceptedBonus,reviewed\n201,79271112233,200,yes\n';
    const plan = buildRemediationPlan({
      csvText: csv,
      tenantSlug: 'prohook',
      members: initial,
    });
    for (const changedMember of [
      member({ balance_points: 450 }),
      member({ external_refs: { teycaBalances: { '101': 450 } } }),
      member({ phone: OTHER_PHONE }),
    ]) {
      const current = buildRemediationPlan({
        csvText: csv,
        tenantSlug: 'prohook',
        members: [changedMember],
      });
      expect(() => assertApplyAllowed(plan, current)).toThrow(
        /source changed/i,
      );
    }
  });
});

describe('remediation idempotency', () => {
  const row = {
    memberId: 'member-a',
    userId: '201',
    acceptedBonus: 200,
    delta: 200,
    targetBalance: 600,
    accountUpdatedAt: '2026-12-14T09:00:00.000Z',
  };

  it('is deterministic and bounded for the same reviewed source snapshot', () => {
    const a = remediationIdempotencyKey('prohook', row);
    expect(a).toBe(remediationIdempotencyKey('prohook', row));
    expect(a).toMatch(/^teyca-remediate:member-a:[0-9a-f]{24}$/);
    expect(a.length).toBeLessThanOrEqual(128);
  });

  it('changes when the accepted correction or source snapshot changes', () => {
    const original = remediationIdempotencyKey('prohook', row);
    expect(
      remediationIdempotencyKey('prohook', {
        ...row,
        acceptedBonus: 250,
        delta: 250,
        targetBalance: 650,
      }),
    ).not.toBe(original);
    expect(
      remediationIdempotencyKey('prohook', {
        ...row,
        accountUpdatedAt: '2026-12-14T10:00:00.000Z',
      }),
    ).not.toBe(original);
  });
});

describe('remediation operation identity', () => {
  it('replays the same reviewed operation but distinguishes a later reviewed source snapshot', () => {
    const plan = buildRemediationPlan({
      csvText: CSV,
      tenantSlug: 'prohook',
      members: [],
    });
    const first = remediationOperationId(plan, plan.rows[0], 0);
    expect(remediationOperationId(plan, plan.rows[0], 0)).toBe(first);
    expect(first).toMatch(/^teyca-op-[0-9a-f]{32}$/);

    const later = { ...plan, sourceFingerprint: 'f'.repeat(64) };
    expect(remediationOperationId(later, plan.rows[0], 0)).not.toBe(first);
    expect(remediationOperationId(plan, plan.rows[0], 1)).not.toBe(first);
  });
});
