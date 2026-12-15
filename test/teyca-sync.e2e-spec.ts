import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { CutoverReadinessService } from '../src/cutover/cutover-readiness.service.js';
import {
  TEYCA_FETCH,
  TeycaClient,
  type TeycaPass,
} from '../src/integrations/teyca/teyca.client.js';
import {
  TeycaSyncService,
  type TeycaSyncReport,
} from '../src/integrations/teyca/teyca-sync.service.js';
import { bootApp, truncateAll } from './helpers.js';
import {
  applyRemediation,
  dryRunRemediation,
} from '../scripts/remediate-teyca-exceptions.mjs';

// Герметичность: пиним тестовый ключ, чтобы реальный .env не мешал.
process.env.TEYCA_API_KEY_PROHOOK = 'teyca-test-key';
process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK = 'loyalty-test';
delete process.env.MOYSKLAD_TOKEN_PROHOOK;

const PASSWORD = 'SuperSecret1!';
const TOKEN = 't-sync';

interface StubPass {
  user_id: number;
  bonus: unknown;
  phone: string;
  first_name?: string | null;
  last_name?: string | null;
  birthday?: string | null;
}

/** Изменяемое состояние «Тейки»: страницы списка по offset. */
const stubState: { passes: StubPass[] } = { passes: [] };

function teycaStub(): Parameters<typeof Object>[0] {
  void 0;
  return async (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => {
    if (init?.headers?.Authorization !== 'teyca-test-key') {
      return { ok: false, status: 401, text: async () => 'unauthorized' };
    }
    if (
      url.endsWith('/v1/authorization') &&
      (init?.method ?? 'GET') === 'GET'
    ) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            tokens: [
              { identifier: 'loyalty-test', token: TOKEN, status: true },
            ],
          }),
      };
    }
    if (url.includes(`/v1/${TOKEN}/passes`)) {
      const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? 0);
      const limit = Number(/limit=(\d+)/.exec(url)?.[1] ?? 100);
      const rows = stubState.passes.slice(offset, offset + limit);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            meta: { size: stubState.passes.length },
            passes: rows,
          }),
      };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };
}

async function readCardState(phone: string) {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  const [row] = await client`
    select m.id as member_id, a.id as account_id, a.balance_points,
           coalesce((select sum(le.points) from ledger_entries le where le.account_id = a.id), 0)::int as ledger_sum,
           coalesce((select sum(pl.remaining_points) from point_lots pl where pl.account_id = a.id and pl.status = 'active'), 0)::int as lots_sum,
           m.external_refs->'teycaBalances' as balances
    from members m join accounts a on a.member_id = m.id
    where m.phone = ${phone}`;
  await client.end();
  return row;
}

describe('Teyca mirror sync (e2e)', () => {
  let app: INestApplication<App>;
  let prohookId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TEYCA_FETCH)
      .useValue(teycaStub())
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    const tenants = app.get(TenantsService);
    prohookId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    stubState.passes = [
      {
        user_id: 101,
        bonus: 500,
        phone: '+7 927 111-22-33',
        first_name: 'Александра',
        last_name: 'Фирстова',
        birthday: '09.03.1999',
      },
      { user_id: 102, bonus: 0, phone: '89271112244' },
    ];
  });

  async function createAdmin(): Promise<void> {
    await app.get(EmployeesService).create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
  }

  async function remediationApi(): Promise<{
    apiUrl: string;
    adminToken: string;
  }> {
    await createAdmin();
    const login = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ login: 'ph-admin', password: PASSWORD });
    const httpServer = app.getHttpServer() as unknown as {
      listening?: boolean;
      address(): { port: number } | string | null;
    };
    if (!httpServer.listening) await app.listen(0, '127.0.0.1');
    const address = httpServer.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test HTTP address');
    }
    return {
      apiUrl: `http://127.0.0.1:${address.port}`,
      adminToken: login.body.accessToken as string,
    };
  }

  it('first pass creates members with opening balances', async () => {
    const sync = app.get(TeycaSyncService);
    const report = await sync.syncAll();
    expect(report.passes).toBe(2);
    expect(report.membersCreated).toBe(2);
    expect(report.openingGiven).toBe(1);
    expect(report.errors).toBe(0);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [member] = await client`
      select first_name, birth_date, external_refs from members
      where external_refs->>'teycaUserId' = '101'`;
    expect(member.first_name).toBe('Александра');
    // postgres.js отдаёт DATE как Date — сравниваем календарную часть.
    expect(new Date(member.birth_date).toISOString().slice(0, 10)).toBe(
      '1999-03-09',
    );
    expect(
      (member.external_refs as { teycaBalances: Record<string, number> })
        .teycaBalances,
    ).toEqual({
      '101': 500,
    });
    const [account] = await client`
      select a.balance_points from accounts a
      join members m on m.id = a.member_id
      where m.external_refs->>'teycaUserId' = '101'`;
    expect(account.balance_points).toBe(500);
    await client.end();
  });

  it.each([
    ['non-numeric string', '12oops'],
    ['fractional string', '12.5'],
    ['fractional number', 12.5],
    ['negative string', '-12'],
    ['negative number', -12],
    ['empty string', ''],
    ['null', null],
    ['object', { value: 12 }],
  ])(
    'quarantines a card with a %s bonus instead of importing zero',
    async (_label, bonus) => {
      stubState.passes = [{ user_id: 103, bonus, phone: '79271112255' }];
      const report = await app.get(TeycaSyncService).syncAll();
      expect(report).toMatchObject({
        passes: 1,
        invalidBonus: 1,
        membersCreated: 0,
        openingGiven: 0,
        adjusted: 0,
        skippedPhone: 0,
        errors: 0,
        complete: false,
      });
      expect(await readCardState('79271112255')).toBeUndefined();
    },
  );

  it('accepts an integer string bonus without weakening validation', async () => {
    stubState.passes = [{ user_id: 103, bonus: '500', phone: '79271112255' }];
    const report = await app.get(TeycaSyncService).syncAll();
    expect(report).toMatchObject({
      invalidBonus: 0,
      membersCreated: 1,
      openingGiven: 1,
    });
    expect(await readCardState('79271112255')).toMatchObject({
      balance_points: 500,
      balances: { '103': 500 },
    });
  });

  it('keeps the previous ledger and mirror untouched when a known card bonus becomes invalid', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    const before = await readCardState('79271112233');
    stubState.passes = [
      { user_id: 101, bonus: '500rub', phone: '79271112233' },
      { user_id: 102, bonus: 0, phone: '79271112244' },
    ];

    const report = await sync.syncAll();
    expect(report).toMatchObject({
      invalidBonus: 1,
      adjusted: 0,
      unchanged: 1,
      complete: false,
      staleCardsRemoved: 0,
      errors: 0,
    });
    expect(await readCardState('79271112233')).toEqual(before);
  });

  it('surfaces quarantined bonuses as a cutover readiness blocker', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: '25руб', phone: '79271112244' },
    ];
    const report = await app.get(TeycaSyncService).syncAll();
    expect(report.invalidBonus).toBe(1);

    process.env.TEYCA_SYNC_ENABLED = 'true';
    try {
      const readiness = await app
        .get(CutoverReadinessService)
        .forTenant({ id: prohookId, slug: 'prohook' });
      expect(readiness.mirror.lastSyncReport?.invalidBonus).toBe(1);
      expect(readiness.ready).toBe(false);
      expect(readiness.blockers).toEqual(
        expect.arrayContaining([
          expect.stringContaining('некорректным бонусом'),
        ]),
      );
    } finally {
      process.env.TEYCA_SYNC_ENABLED = 'false';
    }
  });

  it('scopes Teyca configuration and reports to ProHook only', async () => {
    await app.get(TeycaSyncService).syncAll();
    const bunker = await app
      .get(TenantsService)
      .create({ slug: 'bunker', name: 'Бункер' });

    const readiness = await app
      .get(CutoverReadinessService)
      .forTenant({ id: bunker.id, slug: bunker.slug });
    expect(readiness.mirror).toEqual({
      configured: false,
      enabled: false,
      lastSyncReport: null,
      duplicateTeycaCards: 0,
      drift: { checked: 0, mismatchCount: 0, mirrorSum: 0, balanceSum: 0 },
    });
    expect(readiness.blockers).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/Тейки|зеркала|дубликатов карт/i),
      ]),
    );
  });

  it('later passes mirror balance changes through idempotent adjustments', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    // Тейка меняет балансы: u1 списала 50, u2 накопила 120, новый u3;
    // u4 — ВТОРАЯ карта того же телефона (300): баллы складываются.
    stubState.passes = [
      { user_id: 101, bonus: 450, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 103, bonus: 75, phone: '79271112255' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    const report = await sync.syncAll();
    expect(report.membersCreated).toBe(1);
    expect(report.adjusted).toBe(3);
    expect(report.errors).toBe(0);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const balances = await client`
      select m.external_refs->>'teycaUserId' as uid, a.balance_points
      from accounts a join members m on m.id = a.member_id
      order by uid`;
    expect(balances).toEqual([
      // Две карты одного телефона: (500 − 50) + 200 = 650.
      { uid: '101', balance_points: 650 },
      { uid: '102', balance_points: 120 },
      { uid: '103', balance_points: 75 },
    ]);
    const entries = await client`
      select idempotency_key, points from ledger_entries
      where entry_type = 'adjustment' order by idempotency_key`;
    expect(entries).toEqual([
      { idempotency_key: 'teyca-new:201', points: 200 },
      { idempotency_key: 'teyca:101:500-450', points: -50 },
      { idempotency_key: 'teyca:102:0-120', points: 120 },
    ]);
    await client.end();

    // Тот же проход ещё раз: всё unchanged, проводки не задваиваются.
    const second = await sync.syncAll();
    expect(second.unchanged).toBe(4);
    expect(second.adjusted).toBe(0);
    expect(second.reconciled).toBe(0);
    const checker = postgres(process.env.DATABASE_URL!, { max: 1 });
    const again = await checker`
      select count(*)::text n from ledger_entries where entry_type = 'adjustment'`;
    expect(again[0].n).toBe('3');
    await checker.end();
  });

  it('preserves a concurrently linked MoySklad counterparty when saving the mirror', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 450, phone: '79271112233' },
      { user_id: 102, bonus: 0, phone: '79271112244' },
    ];

    const ledger = app.get(LedgerService);
    const originalAdjustment = ledger.syncAdjustment.bind(ledger);
    let concurrentLinkWritten = false;
    const spy = vi
      .spyOn(ledger, 'syncAdjustment')
      .mockImplementation(async (input) => {
        const result = await originalAdjustment(input);
        if (
          input.idempotencyKey === 'teyca:101:500-450' &&
          !concurrentLinkWritten
        ) {
          concurrentLinkWritten = true;
          const client = postgres(process.env.DATABASE_URL!, { max: 1 });
          await client`
          update members
          set external_refs = external_refs || jsonb_build_object('msCounterpartyId', 'cp-concurrent')
          where external_refs->>'teycaUserId' = '101'`;
          await client.end();
        }
        return result;
      });

    try {
      const report = await sync.syncAll();
      expect(report.errors).toBe(0);
      expect(report.adjusted).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(concurrentLinkWritten).toBe(true);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [member] = await client`
      select external_refs->>'msCounterpartyId' as ms_id
      from members where external_refs->>'teycaUserId' = '101'`;
    await client.end();
    expect(member.ms_id).toBe('cp-concurrent');
  });

  it('reconciles nonzero drift through the account ledger and lots', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [account] = await client`
      select a.id from accounts a join members m on m.id = a.member_id
      where m.external_refs->>'teycaUserId' = '101'`;
    await client.end();

    // A real ledger operation keeps balance = Σ entries = Σ lots at 550,
    // while the Teyca mirror remains at 500.
    await app.get(LedgerService).syncAdjustment({
      tenantId: prohookId,
      accountId: account.id,
      points: 50,
      reason: 'Test drift before reconciliation',
      idempotencyKey: 'test:teyca-reconciliation-drift',
    });

    const report = await sync.syncAll();
    expect(report.errors).toBe(0);
    expect(report.reconciled).toBe(1);

    const checker = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [after] = await checker`
      select a.balance_points,
             coalesce((select sum(le.points) from ledger_entries le where le.account_id = a.id), 0)::int as ledger_sum,
             coalesce((select sum(pl.remaining_points) from point_lots pl where pl.account_id = a.id and pl.status = 'active'), 0)::int as lots_sum
      from accounts a join members m on m.id = a.member_id
      where m.external_refs->>'teycaUserId' = '101'`;
    await checker.end();
    expect(after).toEqual({
      balance_points: 500,
      ledger_sum: 500,
      lots_sum: 500,
    });
  });

  it('removes disappeared cards and reconciles their balances after a complete pass', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    const report = await sync.syncAll();
    expect(report.errors).toBe(0);
    expect(report.complete).toBe(true);
    expect(report.staleCardsRemoved).toBe(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = await client`
      select m.phone, a.balance_points, m.external_refs->'teycaBalances' as balances
      from members m join accounts a on a.member_id = m.id
      order by m.phone`;
    await client.end();
    expect(rows).toEqual([
      { phone: '79271112233', balance_points: 500, balances: { '101': 500 } },
      { phone: '79271112244', balance_points: 0, balances: {} },
    ]);
  });

  it('removes a stale legacy single-card mirror after a complete pass', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    const legacy = postgres(process.env.DATABASE_URL!, { max: 1 });
    await legacy`
      update members
      set external_refs = jsonb_build_object('teycaUserId', '102', 'teycaBalance', 120)
      where phone = '79271112244'`;
    await legacy.end();

    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    const report = await sync.syncAll();
    expect(report.errors).toBe(0);
    expect(report.staleCardsRemoved).toBe(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [stale] = await client`
      select a.balance_points, m.external_refs->'teycaBalances' as balances
      from members m join accounts a on a.member_id = m.id
      where m.phone = '79271112244'`;
    await client.end();
    expect(stale).toEqual({ balance_points: 0, balances: {} });
  });

  it('moves a card to the member for its changed phone without duplicating its balance', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112255' },
    ];
    const report = await sync.syncAll();
    expect(report.errors).toBe(0);
    expect(report.membersCreated).toBe(1);
    expect(report.staleCardsRemoved).toBe(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = await client`
      select m.phone, a.balance_points,
             coalesce((select sum(le.points) from ledger_entries le where le.account_id = a.id), 0)::int as ledger_sum,
             coalesce((select sum(pl.remaining_points) from point_lots pl where pl.account_id = a.id and pl.status = 'active'), 0)::int as lots_sum,
             m.external_refs->'teycaBalances' as balances
      from members m join accounts a on a.member_id = m.id
      order by m.phone`;
    await client.end();
    expect(rows).toEqual([
      {
        phone: '79271112233',
        balance_points: 500,
        ledger_sum: 500,
        lots_sum: 500,
        balances: { '101': 500 },
      },
      {
        phone: '79271112244',
        balance_points: 0,
        ledger_sum: 0,
        lots_sum: 0,
        balances: {},
      },
      {
        phone: '79271112255',
        balance_points: 120,
        ledger_sum: 120,
        lots_sum: 120,
        balances: { '102': 120 },
      },
    ]);
  });

  it('moves a secondary card to an existing member without replaying the old owner key', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    // Same-owner recovery must still replay the legacy global key without credit.
    const legacyCrash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await legacyCrash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    await legacyCrash.end();
    await sync.syncAll();

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 201, bonus: 200, phone: '79271112244' },
    ];
    const report = await sync.syncAll();
    expect(report.errors).toBe(0);

    // Losing only the new owner's mirror must replay the scoped entry, not credit again.
    const scopedCrash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await scopedCrash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112244'`;
    expect((await sync.syncAll()).errors).toBe(0);
    const scopedEntries = await scopedCrash`
      select idempotency_key, points from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by idempotency_key`;
    expect(scopedEntries).toHaveLength(2);
    expect(
      scopedEntries.filter((row) => row.idempotency_key === 'teyca-new:201'),
    ).toHaveLength(1);
    await scopedCrash.end();

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = await client`
      select m.phone, a.balance_points,
             coalesce((select sum(le.points) from ledger_entries le where le.account_id = a.id), 0)::int as ledger_sum,
             coalesce((select sum(pl.remaining_points) from point_lots pl where pl.account_id = a.id and pl.status = 'active'), 0)::int as lots_sum,
             m.external_refs->'teycaBalances' as balances
      from members m join accounts a on a.member_id = m.id
      order by m.phone`;
    await client.end();
    expect(rows).toEqual([
      {
        phone: '79271112233',
        balance_points: 500,
        ledger_sum: 500,
        lots_sum: 500,
        balances: { '101': 500 },
      },
      {
        phone: '79271112244',
        balance_points: 320,
        ledger_sum: 320,
        lots_sum: 320,
        balances: { '102': 120, '201': 200 },
      },
    ]);
  });

  it('scopes a repeated balance transition to the new owner without duplicate recovery credit', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    await sync.syncAll();
    for (const bonus of [450, 500]) {
      stubState.passes = [
        { user_id: 101, bonus, phone: '79271112233' },
        { user_id: 102, bonus: 120, phone: '79271112244' },
      ];
      await sync.syncAll();
    }

    // Move after 450→500 already used the global transition key on member A.
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112244' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    await sync.syncAll();
    for (const bonus of [450, 500]) {
      stubState.passes = [
        { user_id: 101, bonus, phone: '79271112244' },
        { user_id: 102, bonus: 120, phone: '79271112244' },
      ];
      expect((await sync.syncAll()).errors).toBe(0);
    }

    // Recover a lost mirror write after the scoped 450→500 adjustment.
    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = jsonb_set(external_refs, '{teycaBalances,101}', '450'::jsonb)
      where phone = '79271112244'`;
    await crash.end();
    expect((await sync.syncAll()).errors).toBe(0);

    const member = await readCardState('79271112244');
    expect(member).toMatchObject({
      balance_points: 620,
      ledger_sum: 620,
      lots_sum: 620,
      balances: { '101': 500, '102': 120 },
    });
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select idempotency_key from ledger_entries
      where idempotency_key like 'teyca:101:%' order by idempotency_key`;
    await client.end();
    for (const transition of ['500-450', '450-500']) {
      expect(
        entries.filter((row) =>
          row.idempotency_key.includes(`:${transition}:`),
        ),
      ).toHaveLength(1);
    }
  });

  it('re-adds a closed card with a different bonus and replays its revision after a crash', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    // Full stale cleanup closes 201 before its reappearance at another value.
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 500,
      balances: { '101': 500 },
    });

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 250, phone: '79271112233' },
    ];
    expect((await sync.syncAll()).errors).toBe(0);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 750,
      ledger_sum: 750,
      lots_sum: 750,
      balances: { '101': 500, '201': 250 },
    });

    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    expect((await sync.syncAll()).errors).toBe(0);
    const entries = await crash`
      select idempotency_key, points from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by created_at`;
    await crash.end();
    expect(entries).toHaveLength(2);
    expect(entries.map((row) => row.points)).toEqual([200, 250]);
    expect(entries[1].idempotency_key).toContain(':v');
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 750,
      ledger_sum: 750,
      lots_sum: 750,
      balances: { '101': 500, '201': 250 },
    });
  });

  it('re-adds after a zero-balance stale close with a fresh revision', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    // Zero the card before stale-close: no ledger close entry can exist.
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 0, phone: '79271112233' },
    ];
    await sync.syncAll();
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    const closeReport = await sync.syncAll();
    expect(closeReport).toMatchObject({ errors: 0, staleCardsRemoved: 1 });
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 500,
      balances: { '101': 500 },
    });
    const closed = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [marker] = await closed`
      select external_refs as closed_at from members where phone = '79271112233'`;
    await closed.end();
    expect(marker.closed_at.teycaClosedAt).toHaveProperty('201');

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 250, phone: '79271112233' },
    ];
    expect((await sync.syncAll()).errors).toBe(0);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 750,
      ledger_sum: 750,
      lots_sum: 750,
      balances: { '101': 500, '201': 250 },
    });
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select idempotency_key from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by created_at`;
    await client.end();
    expect(entries).toHaveLength(2);
    expect(entries[1].idempotency_key).toContain(':v');
  });

  it('applies only the delta when a committed addition outlives its mirror and the source changes', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 250, phone: '79271112233' },
    ];
    expect((await sync.syncAll()).errors).toBe(0);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 750,
      ledger_sum: 750,
      lots_sum: 750,
      balances: { '101': 500, '201': 250 },
    });

    // Repeating recovery after the delta committed must not credit it again.
    await crash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    expect((await sync.syncAll()).errors).toBe(0);
    const entries = await crash`
      select idempotency_key, points from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by created_at`;
    await crash.end();
    expect(entries.map((row) => row.points)).toEqual([200, 50]);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 750,
      ledger_sum: 750,
      lots_sum: 750,
      balances: { '101': 500, '201': 250 },
    });
  });

  it('recovers a changed source from the actual zero balance instead of reversing committed points again', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [{ user_id: 101, bonus: 0, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 0, phone: '79271112233' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    const account = await readCardState('79271112233');
    await app.get(LedgerService).syncAdjustment({
      tenantId: prohookId,
      accountId: account.account_id,
      points: -200,
      reason: 'Reverse committed points before source recovery',
      idempotencyKey: 'test:reverse-before-recovery-single',
    });
    expect(account.balance_points).toBe(200);

    stubState.passes = [
      { user_id: 101, bonus: 0, phone: '79271112233' },
      { user_id: 201, bonus: 100, phone: '79271112233' },
    ];
    expect((await sync.syncAll()).errors).toBe(0);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 100,
      ledger_sum: 100,
      lots_sum: 100,
      balances: { '101': 0, '201': 100 },
    });
    const entries = await crash`
      select idempotency_key, points from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by created_at`;
    await crash.end();
    expect(entries.map((row) => row.points)).toEqual([200, 100]);
  });

  it('uses the actual balance and sibling mirror sum for changed-source recovery', async () => {
    const sync = app.get(TeycaSyncService);
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 200, phone: '79271112233' },
    ];
    await sync.syncAll();

    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = external_refs #- '{teycaBalances,201}'
      where phone = '79271112233'`;
    const account = await readCardState('79271112233');
    await app.get(LedgerService).syncAdjustment({
      tenantId: prohookId,
      accountId: account.account_id,
      points: -200,
      reason: 'Reverse committed points before sibling recovery',
      idempotencyKey: 'test:reverse-before-recovery-sibling',
    });

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 100, phone: '79271112233' },
    ];
    expect((await sync.syncAll()).errors).toBe(0);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 600,
      ledger_sum: 600,
      lots_sum: 600,
      balances: { '101': 500, '201': 100 },
    });
    const entries = await crash`
      select idempotency_key, points from ledger_entries
      where idempotency_key like 'teyca-new:201%' order by created_at`;
    await crash.end();
    expect(entries.map((row) => row.points)).toEqual([200, 100]);
  });

  it('keeps stale cards untouched after a partial pass', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 103, bonus: 75, phone: '79271112255' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();

    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const report = await sync.syncAll({ maxPasses: 1 });
    expect(report).toMatchObject({ complete: false, staleCardsRemoved: 0 });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [stale] = await client`
      select a.balance_points, m.external_refs->'teycaBalances' as balances
      from members m join accounts a on a.member_id = m.id
      where m.phone = '79271112255'`;
    await client.end();
    expect(stale).toEqual({ balance_points: 75, balances: { '103': 75 } });
  });

  it('reports whether a maxPasses run actually covered the full source', async () => {
    const sync = app.get(TeycaSyncService);
    const partial = await sync.syncAll({ maxPasses: 1 });
    expect(partial).toMatchObject({
      passes: 1,
      sourceSize: 2,
      complete: false,
    });

    const complete = await sync.syncAll({ maxPasses: 2 });
    expect(complete).toMatchObject({
      passes: 2,
      sourceSize: 2,
      complete: true,
    });
  });

  it('does not clean up or reconcile an empty source', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    const before = [
      await readCardState('79271112233'),
      await readCardState('79271112244'),
    ];

    stubState.passes = [];
    const report = await sync.syncAll();
    expect(report).toMatchObject({
      passes: 0,
      sourceSize: 0,
      complete: false,
      staleCardsRemoved: 0,
      reconciled: 0,
    });
    expect([
      await readCardState('79271112233'),
      await readCardState('79271112244'),
    ]).toEqual(before);
  });

  it('marks meta.size changes incomplete and keeps stale cards untouched', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 103, bonus: 75, phone: '79271112255' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    const before = await readCardState('79271112255');
    const client = app.get(TeycaClient);
    const spy = vi
      .spyOn(client, 'passesPage')
      .mockResolvedValueOnce({
        size: 3,
        passes: [
          {
            userId: '101',
            bonus: 500,
            phone: '79271112233',
            firstName: null,
            lastName: null,
            middleName: null,
            birthDate: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        size: 2,
        passes: [
          {
            userId: '102',
            bonus: 120,
            phone: '79271112244',
            firstName: null,
            lastName: null,
            middleName: null,
            birthDate: null,
          },
        ],
      });
    try {
      const report = await sync.syncAll();
      expect(report).toMatchObject({
        complete: false,
        sourceSize: 2,
        staleCardsRemoved: 0,
      });
    } finally {
      spy.mockRestore();
    }
    expect(await readCardState('79271112255')).toEqual(before);
  });

  it('reports duplicate source cards before processing the second occurrence', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 100, phone: '79271112233' },
      { user_id: 101, bonus: 200, phone: '79271112244' },
    ];
    const report = await app.get(TeycaSyncService).syncAll();
    expect(report.duplicateCards).toBe(1);
    expect(report.complete).toBe(false);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 100,
      balances: { '101': 100 },
    });
    expect(await readCardState('79271112244')).toBeUndefined();
  });

  it('turns a registration unique conflict into an explicit mapping error', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    const report = { unchanged: 0 } as TeycaSyncReport;
    const pass: TeycaPass = {
      userId: '103',
      bonus: 10,
      phone: '79271112233',
      firstName: null,
      lastName: null,
      middleName: null,
      birthDate: null,
    };
    const register = (
      sync as unknown as {
        registerMember(
          tenant: { id: string; slug: string },
          phone: string,
          pass: TeycaPass,
          report: TeycaSyncReport,
        ): Promise<string | null>;
      }
    ).registerMember.bind(sync);
    await expect(
      register({ id: prohookId, slug: 'prohook' }, pass.phone, pass, report),
    ).rejects.toThrow('не привязана');
    expect(report.unchanged).toBe(0);
  });

  it('saves a fresh failed report when a sync attempt throws', async () => {
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    const client = app.get(TeycaClient);
    const spy = vi
      .spyOn(client, 'passesPage')
      .mockRejectedValue(new Error('source exploded'));
    try {
      await expect(sync.syncAll()).rejects.toThrow('source exploded');
    } finally {
      spy.mockRestore();
    }
    const db = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [setting] = await db`
      select value from system_settings where key = 'teyca:lastSyncReport'`;
    await db.end();
    expect(setting.value).toMatchObject({ complete: false, errors: 1 });
    expect(setting.value.errorSamples[0]).toContain('source exploded');
  });

  it('uses a fresh versioned key for a repeated card cycle but replays crash recovery', async () => {
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    stubState.passes = [{ user_id: 101, bonus: 450, phone: '79271112233' }];
    await sync.syncAll();
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    await sync.syncAll();

    // The 450→500 ledger entry committed, but its mirror write was lost.
    const crash = postgres(process.env.DATABASE_URL!, { max: 1 });
    await crash`
      update members set external_refs = jsonb_set(external_refs, '{teycaBalances,101}', '450'::jsonb)
      where phone = '79271112233'`;
    await crash.end();
    await sync.syncAll();

    // Repeating 500→450 at the same balance is a new legitimate correction.
    stubState.passes = [{ user_id: 101, bonus: 450, phone: '79271112233' }];
    await sync.syncAll();
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select idempotency_key from ledger_entries
      where idempotency_key like 'teyca:101:%' order by idempotency_key`;
    await client.end();
    expect(
      entries.filter((row) =>
        row.idempotency_key.startsWith('teyca:101:500-450'),
      ),
    ).toHaveLength(2);
    expect(
      entries.filter((row) =>
        row.idempotency_key.startsWith('teyca:101:450-500'),
      ),
    ).toHaveLength(1);
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 450,
      ledger_sum: 450,
      lots_sum: 450,
      balances: { '101': 450 },
    });
  });

  it('uses a fresh deterministic key when the same reconcile drift repeats', async () => {
    stubState.passes = [{ user_id: 101, bonus: 500, phone: '79271112233' }];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    for (const suffix of ['first', 'second']) {
      const account = await readCardState('79271112233');
      await app.get(LedgerService).syncAdjustment({
        tenantId: prohookId,
        accountId: account.account_id,
        points: 50,
        reason: `Repeat drift ${suffix}`,
        idempotencyKey: `test:repeat-reconcile-${suffix}`,
      });
      const report = await sync.syncAll();
      expect(report.errors).toBe(0);
      expect(account.balance_points).toBe(500);
    }
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 500,
      ledger_sum: 500,
      lots_sum: 500,
    });
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = await client`
      select idempotency_key from ledger_entries where idempotency_key like 'teyca-sum:%'`;
    await client.end();
    expect(entries).toHaveLength(2);
  });

  it('preserves an atomic concurrent update to another card of the same member', async () => {
    stubState.passes = [
      { user_id: 201, bonus: 200, phone: '79271112233' },
      { user_id: 101, bonus: 500, phone: '79271112233' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    stubState.passes = [
      { user_id: 201, bonus: 250, phone: '79271112233' },
      { user_id: 101, bonus: 450, phone: '79271112233' },
    ];
    const ledger = app.get(LedgerService);
    const original = ledger.syncAdjustment.bind(ledger);
    const spy = vi
      .spyOn(ledger, 'syncAdjustment')
      .mockImplementation(async (input) => {
        const result = await original(input);
        if (input.idempotencyKey === 'teyca:101:500-450') {
          await original({
            tenantId: prohookId,
            accountId: input.accountId,
            points: 25,
            reason: 'Concurrent update for card 201',
            idempotencyKey: 'test:concurrent-card-201',
          });
          const client = postgres(process.env.DATABASE_URL!, { max: 1 });
          await client`
          update members set external_refs = jsonb_set(external_refs, '{teycaBalances,201}', '275'::jsonb)
          where phone = '79271112233'`;
          await client.end();
        }
        return result;
      });
    try {
      await sync.syncAll();
    } finally {
      spy.mockRestore();
    }
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 725,
      ledger_sum: 725,
      lots_sum: 725,
      balances: { '201': 275, '101': 450 },
    });
  });

  it('closes the old owner before crediting a moved card when a later card fails', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 102, bonus: 120, phone: '79271112244' },
      { user_id: 103, bonus: 75, phone: '79271112255' },
    ];
    const sync = app.get(TeycaSyncService);
    await sync.syncAll();
    stubState.passes = [
      { user_id: 102, bonus: 120, phone: '79271112266' },
      { user_id: 103, bonus: 80, phone: '79271112255' },
      { user_id: 101, bonus: 500, phone: '79271112233' },
    ];
    const ledger = app.get(LedgerService);
    const original = ledger.syncAdjustment.bind(ledger);
    const spy = vi
      .spyOn(ledger, 'syncAdjustment')
      .mockImplementation(async (input) => {
        if (input.idempotencyKey.includes('103'))
          throw new Error('unrelated card failed');
        return original(input);
      });
    let report: TeycaSyncReport;
    try {
      report = await sync.syncAll();
    } finally {
      spy.mockRestore();
    }
    expect(report.errors).toBe(1);
    expect(await readCardState('79271112244')).toMatchObject({
      balance_points: 0,
      ledger_sum: 0,
      lots_sum: 0,
      balances: {},
    });
    expect(await readCardState('79271112266')).toMatchObject({
      balance_points: 120,
      ledger_sum: 120,
      lots_sum: 120,
      balances: { '102': 120 },
    });
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const owners = await client`
      select phone from members where external_refs->'teycaBalances' ? '102'`;
    await client.end();
    expect(owners).toEqual([{ phone: '79271112266' }]);
  });

  it('remediates reviewed exceptions idempotently through ledger operations with audit', async () => {
    stubState.passes = [
      { user_id: 101, bonus: 500, phone: '79271112233' },
      { user_id: 201, bonus: 'not-a-number', phone: '79271112233' },
      { user_id: 103, bonus: -1, phone: '79271112255' },
    ];
    const sync = app.get(TeycaSyncService);
    const initialReport = await sync.syncAll();
    expect(initialReport).toMatchObject({
      invalidBonus: 2,
      membersCreated: 1,
      errors: 0,
    });
    expect(await readCardState('79271112233')).toMatchObject({
      balance_points: 500,
      balances: { '101': 500 },
    });

    const csv = [
      'userId,phone,acceptedBonus,reviewed',
      '201,79271112233,200,yes',
      '103,79271112255,75,yes',
      '',
    ].join('\n');
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const plan = await dryRunRemediation({ sql, csvText: csv });
      expect(plan.applyEligible).toBe(true);
      expect(plan.rows).toHaveLength(2);
      expect(plan.rows[0]).toMatchObject({
        delta: 200,
        targetBalance: 700,
        createMember: false,
      });
      expect(plan.rows[1]).toMatchObject({
        delta: 75,
        targetBalance: 75,
        createMember: true,
        createAccount: true,
      });

      await createAdmin();
      const login = await request(app.getHttpServer())
        .post('/v1/auth/login')
        .send({ login: 'ph-admin', password: PASSWORD });
      await app.listen(0, '127.0.0.1');
      const httpServer = app.getHttpServer() as unknown as {
        address(): { port: number } | string | null;
      };
      const address = httpServer.address();
      if (!address || typeof address === 'string')
        throw new Error('No test HTTP address');
      const apiUrl = `http://127.0.0.1:${address.port}`;
      const applied = await applyRemediation({
        sql,
        csvText: csv,
        plan,
        apiUrl,
        adminToken: login.body.accessToken as string,
      });
      expect(applied).toHaveLength(2);

      expect(await readCardState('79271112233')).toMatchObject({
        balance_points: 700,
        ledger_sum: 700,
        lots_sum: 700,
        balances: { '101': 500, '201': 200 },
      });
      expect(await readCardState('79271112255')).toMatchObject({
        balance_points: 75,
        ledger_sum: 75,
        lots_sum: 75,
        balances: { '103': 75 },
      });
      const firstAudit = await sql`
        select action, details from audit_logs
        where action = 'teyca.exception_remediated' order by created_at`;
      expect(firstAudit).toHaveLength(2);
      expect(
        firstAudit
          .map((row) => row.details.userId)
          .sort((a, b) => a.localeCompare(b)),
      ).toEqual(['103', '201']);
      expect(
        firstAudit.every(
          (row) => row.details.dryRunInputHash === plan.inputHash,
        ),
      ).toBe(true);

      const secondPlan = await dryRunRemediation({ sql, csvText: csv });
      expect(
        secondPlan.rows.every((row) => row.delta === 0 && !row.mirrorChanged),
      ).toBe(true);
      await applyRemediation({
        sql,
        csvText: csv,
        plan: secondPlan,
        apiUrl,
        adminToken: login.body.accessToken as string,
      });
      const counts = await sql`
        select
          (select count(*)::int from ledger_entries where idempotency_key like 'teyca-remediate:%') as entries,
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits,
          (select count(*)::int from members where phone in ('79271112233', '79271112255')) as members`;
      expect(counts[0]).toEqual({ entries: 2, audits: 2, members: 2 });

      const changedCsv =
        'userId,phone,acceptedBonus,reviewed\n104,79271112255,25,yes\n';
      const stalePlan = await dryRunRemediation({ sql, csvText: changedCsv });
      const account = await readCardState('79271112255');
      await app.get(LedgerService).syncAdjustment({
        tenantId: prohookId,
        accountId: account.account_id,
        points: 5,
        reason: 'Concurrent source change before remediation apply',
        idempotencyKey: 'test:remediation-source-changed',
      });
      await expect(
        applyRemediation({
          sql,
          csvText: changedCsv,
          plan: stalePlan,
          apiUrl,
          adminToken: login.body.accessToken as string,
        }),
      ).rejects.toThrow(/source changed/i);
      const [quarantined] = await sql`
        select external_refs->'teycaBalances' as balances from members where phone = '79271112255'`;
      expect(quarantined.balances).not.toHaveProperty('104');
    } finally {
      await sql.end();
    }
  });

  it('review remediation applies only freshly validated rows when plan rows are mutated or added', async () => {
    await app.get(TeycaSyncService).syncAll();
    const csv =
      'userId,phone,acceptedBonus,reviewed\n201,79271112233,200,yes\n';
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const plan = await dryRunRemediation({ sql, csvText: csv });
      plan.rows[0].acceptedBonus = 999;
      plan.rows[0].delta = 999;
      plan.rows[0].targetBalance = 1499;
      plan.rows.push({
        ...plan.rows[0],
        userId: 'injected',
        phone: '79271112255',
        acceptedBonus: 100,
        memberId: null,
        accountId: null,
        createMember: true,
        createAccount: true,
        balanceBefore: 0,
        targetBalance: 100,
        delta: 100,
        externalRefsBefore: {},
      });
      const auth = await remediationApi();
      const results = await applyRemediation({
        sql,
        csvText: csv,
        plan,
        ...auth,
      });

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ userId: '201', delta: 200 });
      expect(await readCardState('79271112233')).toMatchObject({
        balance_points: 700,
        balances: { '101': 500, '201': 200 },
      });
      expect(await readCardState('79271112255')).toBeUndefined();
    } finally {
      await sql.end();
    }
  });

  it('review remediation reuses one new member for several reviewed cards', async () => {
    const csv = [
      'userId,phone,acceptedBonus,reviewed',
      '103,79271112255,75,yes',
      '104,79271112255,25,yes',
      '',
    ].join('\n');
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const plan = await dryRunRemediation({ sql, csvText: csv });
      expect(plan.rows[1]).toMatchObject({
        createMember: true,
        balanceBefore: 75,
        targetBalance: 100,
        delta: 25,
        mirrorAfter: { '103': 75, '104': 25 },
      });
      const auth = await remediationApi();
      await applyRemediation({ sql, csvText: csv, plan, ...auth });

      expect(await readCardState('79271112255')).toMatchObject({
        balance_points: 100,
        ledger_sum: 100,
        lots_sum: 100,
        balances: { '103': 75, '104': 25 },
      });
      const [counts] = await sql`
        select count(*)::int as members,
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits
        from members where phone = '79271112255'`;
      expect(counts).toEqual({ members: 1, audits: 2 });
    } finally {
      await sql.end();
    }
  });

  it('review remediation resumes persisted operations after a lost response and replays the same CSV', async () => {
    await app.get(TeycaSyncService).syncAll();
    const csv = [
      'userId,phone,acceptedBonus,reviewed',
      '201,79271112233,200,yes',
      '103,79271112255,75,yes',
      '',
    ].join('\n');
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const plan = await dryRunRemediation({ sql, csvText: csv });
      const auth = await remediationApi();
      let responseLost = false;
      const fetchImpl: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const url = input instanceof Request ? input.url : input.toString();
        if (
          !responseLost &&
          init?.method === 'POST' &&
          url.endsWith('/v1/teyca/remediations')
        ) {
          responseLost = true;
          throw new Error('simulated client disconnect after commit');
        }
        return response;
      };
      await expect(
        applyRemediation({ sql, csvText: csv, plan, ...auth, fetchImpl }),
      ).rejects.toThrow('simulated client disconnect');
      expect(responseLost).toBe(true);

      const resumed = await applyRemediation({
        sql,
        csvText: csv,
        plan,
        ...auth,
      });
      expect(resumed).toHaveLength(2);
      await applyRemediation({ sql, csvText: csv, plan, ...auth });
      const [counts] = await sql`
        select
          (select count(*)::int from ledger_entries where idempotency_key like 'teyca-remediate:%') as entries,
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits`;
      expect(counts).toEqual({ entries: 2, audits: 2 });
      const operationTenantId = plan.tenantId;
      if (!operationTenantId) throw new Error('Dry-run has no tenantId');
      const operations = await sql`
        select value from system_settings
        where key like 'teyca:remediationOperation:%'
          and value->'operation'->>'inputHash' = ${plan.inputHash}
          and value->'operation'->>'tenantId' = ${operationTenantId}
        order by key`;
      expect(operations).toHaveLength(2);
      expect(
        operations.every(
          (row) =>
            row.value.status === 'completed' &&
            row.value.operation.balanceBefore !== null &&
            row.value.operation.delta !== 0 &&
            row.value.operation.idempotencyKey,
        ),
      ).toBe(true);
      expect(await readCardState('79271112233')).toMatchObject({
        balance_points: 700,
        ledger_sum: 700,
        lots_sum: 700,
      });
      expect(await readCardState('79271112255')).toMatchObject({
        balance_points: 75,
        ledger_sum: 75,
        lots_sum: 75,
      });
    } finally {
      await sql.end();
    }
  });

  it('review remediation gives a later legitimate operation a distinct audit and ledger key', async () => {
    await app.get(TeycaSyncService).syncAll();
    const csv =
      'userId,phone,acceptedBonus,reviewed\n201,79271112233,200,yes\n';
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const plan = await dryRunRemediation({ sql, csvText: csv });
      const auth = await remediationApi();
      const [first] = await applyRemediation({
        sql,
        csvText: csv,
        plan,
        ...auth,
      });
      const account = await readCardState('79271112233');
      await app.get(LedgerService).syncAdjustment({
        tenantId: prohookId,
        accountId: account.account_id,
        points: 50,
        reason: 'Legitimate later points movement',
        idempotencyKey: 'test:review-remediation-later-operation',
      });
      const laterPlan = await dryRunRemediation({ sql, csvText: csv });
      const [later] = await applyRemediation({
        sql,
        csvText: csv,
        plan: laterPlan,
        ...auth,
      });
      expect(later.delta).toBe(-50);
      expect(later.eventKey).not.toBe(first.eventKey);
      expect(later.idempotencyKey).not.toBe(first.idempotencyKey);
      await applyRemediation({ sql, csvText: csv, plan: laterPlan, ...auth });
      const [counts] = await sql`
        select
          (select count(*)::int from ledger_entries where idempotency_key like 'teyca-remediate:%') as entries,
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits`;
      expect(counts).toEqual({ entries: 2, audits: 2 });
    } finally {
      await sql.end();
    }
  });

  it('review remediation rejects a concurrent balance change without partial writes', async () => {
    await app.get(TeycaSyncService).syncAll();
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      const [member] = await sql`
        select id, external_refs from members where phone = '79271112233'`;
      const account = await readCardState('79271112233');
      await app.get(LedgerService).syncAdjustment({
        tenantId: prohookId,
        accountId: account.account_id,
        points: 50,
        reason: 'Concurrent balance precondition change',
        idempotencyKey: 'test:review-remediation-precondition-change',
      });
      const { TeycaRemediationService } =
        await import('../src/integrations/teyca/teyca-remediation.service.js');
      const operationId = 'teyca-op-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      await expect(
        app.get(TeycaRemediationService).execute({
          tenantId: prohookId,
          operationId,
          idempotencyKey: 'teyca-remediate:concurrent-balance',
          inputHash: 'a'.repeat(64),
          userId: '201',
          phone: '79271112233',
          acceptedBonus: 200,
          memberId: member.id,
          createMember: false,
          expectedBalance: 500,
          targetBalance: 700,
          delta: 200,
          expectedExternalRefs: member.external_refs,
          mirrorAfter: { '101': 500, '201': 200 },
        }),
      ).rejects.toThrow(/expected balance/i);
      expect(await readCardState('79271112233')).toMatchObject({
        balance_points: 550,
        ledger_sum: 550,
        lots_sum: 550,
        balances: { '101': 500 },
      });
      const [writes] = await sql`
        select
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits,
          (select count(*)::int from system_settings where key = ${`teyca:remediationOperation:${operationId}`}) as operations`;
      expect(writes).toEqual({ audits: 0, operations: 0 });
    } finally {
      await sql.end();
    }
  });

  it('review remediation rolls back ledger when a concurrent mirror change fails the commit', async () => {
    await app.get(TeycaSyncService).syncAll();
    const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
    const key = 'teyca-remediate:atomic-mirror-rollback';
    const original = Object.getOwnPropertyDescriptor(
      LedgerService.prototype,
      'syncAdjustment',
    )!.value as LedgerService['syncAdjustment'];
    const spy = vi
      .spyOn(LedgerService.prototype, 'syncAdjustment')
      .mockImplementation(async function (this: LedgerService, input) {
        const result = await original.call(this, input);
        if (input.idempotencyKey === key) {
          await sql`
            update members
            set external_refs = external_refs || '{"msCounterpartyId":"cp-concurrent-remediation"}'::jsonb
            where phone = '79271112233'`;
        }
        return result;
      });
    try {
      const [member] = await sql`
        select id, external_refs from members where phone = '79271112233'`;
      const { TeycaRemediationService } =
        await import('../src/integrations/teyca/teyca-remediation.service.js');
      const operationId = 'teyca-op-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      await expect(
        app.get(TeycaRemediationService).execute({
          tenantId: prohookId,
          operationId,
          idempotencyKey: key,
          inputHash: 'b'.repeat(64),
          userId: '201',
          phone: '79271112233',
          acceptedBonus: 200,
          memberId: member.id,
          createMember: false,
          expectedBalance: 500,
          targetBalance: 700,
          delta: 200,
          expectedExternalRefs: member.external_refs,
          mirrorAfter: { '101': 500, '201': 200 },
        }),
      ).rejects.toThrow(/mirror/i);
      const state = await readCardState('79271112233');
      expect(state).toMatchObject({
        balance_points: 500,
        ledger_sum: 500,
        lots_sum: 500,
        balances: { '101': 500 },
      });
      const [after] = await sql`
        select m.external_refs->>'msCounterpartyId' as ms_id,
          (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits,
          (select count(*)::int from system_settings where key = ${`teyca:remediationOperation:${operationId}`}) as operations
        from members m where phone = '79271112233'`;
      expect(after).toEqual({
        ms_id: 'cp-concurrent-remediation',
        audits: 0,
        operations: 0,
      });
    } finally {
      spy.mockRestore();
      await sql.end();
    }
  });

  it('review remediation CLI repeats apply after a lost committed response', async () => {
    await app.get(TeycaSyncService).syncAll();
    const auth = await remediationApi();
    const directory = await mkdtemp(join(tmpdir(), 'teyca-remediation-cli-'));
    const csvPath = join(directory, 'reviewed.csv');
    const planPath = join(directory, 'plan.json');
    await writeFile(
      csvPath,
      'userId,phone,acceptedBonus,reviewed\n201,79271112233,200,yes\n',
      'utf8',
    );
    const runCli = (
      apiUrl: string,
      apply: boolean,
    ): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const args = [
          'scripts/remediate-teyca-exceptions.mjs',
          '--csv',
          csvPath,
          '--plan',
          planPath,
          '--api',
          apiUrl,
          ...(apply ? ['--apply'] : []),
        ];
        const child = spawn(process.execPath, args, {
          cwd: process.cwd(),
          env: {
            ...process.env,
            DATABASE_URL: process.env.DATABASE_URL!,
            LOYALTY_ADMIN_LOGIN: 'ph-admin',
            LOYALTY_ADMIN_PASSWORD: PASSWORD,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
          stdout += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ code: code ?? 1, stdout, stderr });
        });
      });

    let dropCommittedResponse = true;
    const proxy = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const upstream = await fetch(`${auth.apiUrl}${req.url}`, {
          method: req.method,
          headers: {
            ...(req.headers.authorization
              ? { Authorization: req.headers.authorization }
              : {}),
            ...(req.headers['content-type']
              ? { 'Content-Type': req.headers['content-type'] }
              : {}),
          },
          body: body.length > 0 ? body : undefined,
        });
        const responseBody = await upstream.arrayBuffer();
        if (
          dropCommittedResponse &&
          req.method === 'POST' &&
          req.url === '/v1/teyca/remediations' &&
          upstream.ok
        ) {
          dropCommittedResponse = false;
          res.socket?.destroy();
          return;
        }
        res.writeHead(upstream.status, {
          'Content-Type':
            upstream.headers.get('content-type') ?? 'application/json',
        });
        res.end(Buffer.from(responseBody));
      })().catch((error: unknown) => {
        if (!res.destroyed) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end(error instanceof Error ? error.message : String(error));
        }
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string') {
      throw new Error('No CLI proxy address');
    }
    const proxyUrl = `http://127.0.0.1:${address.port}`;
    try {
      const dryRun = await runCli(proxyUrl, false);
      expect(dryRun).toMatchObject({ code: 0 });
      const firstApply = await runCli(proxyUrl, true);
      expect(firstApply.code).toBe(1);
      expect(firstApply.stderr).toMatch(/fetch failed|terminated|socket/i);
      expect(dropCommittedResponse).toBe(false);
      // The upstream response was successful: the financial operation committed.
      expect(await readCardState('79271112233')).toMatchObject({
        balance_points: 700,
        ledger_sum: 700,
        lots_sum: 700,
        balances: { '101': 500, '201': 200 },
      });

      // Documented recovery: repeat the exact same --apply command/artifact.
      const repeatedApply = await runCli(auth.apiUrl, true);
      expect(repeatedApply).toMatchObject({ code: 0, stderr: '' });
      expect(repeatedApply.stdout).toContain(
        'Remediation complete: 1 reviewed rows.',
      );
      const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
      try {
        const [counts] = await sql`
          select
            (select count(*)::int from ledger_entries where idempotency_key like 'teyca-remediate:%') as entries,
            (select count(*)::int from audit_logs where action = 'teyca.exception_remediated') as audits`;
        expect(counts).toEqual({ entries: 1, audits: 1 });
      } finally {
        await sql.end();
      }
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('manual admin trigger returns the report', async () => {
    await createAdmin();
    const login = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ login: 'ph-admin', password: PASSWORD });
    const token = login.body.accessToken as string;
    const response = await request(app.getHttpServer())
      .post('/v1/teyca/sync')
      .set('Authorization', `Bearer ${token}`)
      .send({ maxPasses: 2 })
      .expect(200);
    expect(response.body.passes).toBe(2);
  });
});
