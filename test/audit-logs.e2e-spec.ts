import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { PromotionsService } from '../src/promotions/promotions.service.js';
import { AuditService } from '../src/audit/audit.service.js';
import { MOYSKLAD_FETCH } from '../src/imports/moysklad.client.js';
import { TEYCA_FETCH } from '../src/integrations/teyca/teyca.client.js';
import { signInitData } from '../src/integrations/telegram/initdata.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import {
  VERIFICATION_SENDERS,
  type SendCodeInput,
  type VerificationSender,
} from '../src/verification/senders.js';
import { bootApp, truncateAll } from './helpers.js';

const PASSWORD = 'SuperSecret1!';
const BOT_TOKEN = '7000000001:TEST-token-for-e2e';
const TG_USER_ID = 424242;

// Hermeticity: pin test-only integration credentials and stub the HTTP layer —
// the global poll/sync tests must never reach MoySklad/Teyca for real.
process.env.MOYSKLAD_TOKEN_PROHOOK = 'ms-test-token';
process.env.TEYCA_API_KEY_PROHOOK = 'teyca-test-key';
process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK = 'loyalty-test';

/** MoySklad with empty catalogs: the poller completes with zero counters. */
function moyskladEmptyStub() {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ rows: [] }),
  });
}

/** Teyca with a ready instance token and zero passes. */
function teycaEmptyStub() {
  return async (url: string) => ({
    ok: true,
    status: 200,
    text: async () =>
      url.includes('/v1/authorization')
        ? JSON.stringify({
            tokens: [
              { identifier: 'loyalty-test', status: true, token: 't-sync' },
            ],
          })
        : JSON.stringify({ passes: [], meta: { size: 0 } }),
  });
}

class CapturingSender implements VerificationSender {
  readonly channel = 'telegram' as const;
  static sent: SendCodeInput[] = [];

  async send(input: SendCodeInput): Promise<void> {
    CapturingSender.sent.push(input);
  }
}

interface AuditRow {
  id: string;
  action: string;
  actorType: string;
  actorId: string | null;
  actor: { id: string; login: string; fullName: string } | null;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
}

async function login(
  app: INestApplication<App>,
  loginName: string,
): Promise<string> {
  const response = await request(app.getHttpServer())
    .post('/v1/auth/login')
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200)
    throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

/** Audit writes are fire-and-forget — poll until the row lands. */
async function waitForAuditRow(
  app: INestApplication<App>,
  token: string,
  action: string,
  timeoutMs = 10_000,
): Promise<AuditRow> {
  for (let i = 0; i < timeoutMs / 100; i += 1) {
    const response = await request(app.getHttpServer())
      .get(`/v1/audit-logs?action=${encodeURIComponent(action)}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const row = (response.body.items as AuditRow[])[0];
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`audit row "${action}" did not appear in time`);
}

function signedInitData(): string {
  return signInitData(
    {
      user: JSON.stringify({
        id: TG_USER_ID,
        first_name: 'Пётр',
        username: 'peter',
      }),
      auth_date: String(Math.floor(Date.now() / 1000)),
    },
    BOT_TOKEN,
  );
}

describe('Audit log «Журнал действий» (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let promotions: PromotionsService;
  let tenantId: string;
  let adminToken: string;
  let cashierToken: string;
  let storeId: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VERIFICATION_SENDERS)
      .useValue({
        telegram: new CapturingSender(),
        max: {
          channel: 'max' as const,
          send: async () => {
            throw new Error(
              'MAX bot token is not configured (external blocker)',
            );
          },
        },
      })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(moyskladEmptyStub())
      .overrideProvider(TEYCA_FETCH)
      .useValue(teycaEmptyStub())
      .compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    promotions = app.get(PromotionsService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    CapturingSender.sent = [];

    tenantId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'ProHook Admin',
      role: 'tenant_admin',
      tenantId,
    });
    await employees.create({
      login: 'ph-cashier',
      password: PASSWORD,
      fullName: 'ProHook Cashier',
      role: 'cashier',
      tenantId,
    });
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    storeId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' })
        .expect(201)
    ).body.id as string;

    const rule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Base 5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    memberId = (
      await request(app.getHttpServer())
        .post('/v1/members')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({ phone: '79001112233', firstName: 'Пётр', lastName: 'Иванов' })
        .expect(201)
    ).body.member.id as string;
  });

  it('joins actor login and fullName into the response; system rows keep actor null', async () => {
    const created = await waitForAuditRow(app, adminToken, 'store.created');
    expect(created.actorType).toBe('employee');
    expect(created.actor).toMatchObject({
      login: 'ph-admin',
      fullName: 'ProHook Admin',
    });
    expect(created.details).toMatchObject({ name: 'Садовая', city: 'Саратов' });

    // The welcome bonus (requires an active welcome_bonus rule) writes a
    // transactional ledger row with no employee — a system audit entry.
    const welcome = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Welcome',
        ruleType: 'welcome_bonus',
        parameters: { points: 100 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${welcome.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    await request(app.getHttpServer())
      .post('/v1/members')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ phone: '79005550001', firstName: 'Бонус' })
      .expect(201);

    const accrual = await waitForAuditRow(app, adminToken, 'ledger.accrual');
    expect(accrual.actorType).toBe('system');
    expect(accrual.actor).toBeNull();
  });

  it('member lifecycle rows carry card number, names and from/to status', async () => {
    const created = await waitForAuditRow(app, adminToken, 'member.created');
    expect(created.entityType).toBe('member');
    expect(created.entityId).toBe(memberId);
    expect(created.actor).toMatchObject({ login: 'ph-cashier' });
    expect(created.details).toMatchObject({
      phone: '79001112233',
      firstName: 'Пётр',
      lastName: 'Иванов',
      source: 'admin_panel',
    });
    expect(typeof created.details?.cardNumber).toBe('number');

    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ firstName: 'Петруха' })
      .expect(200);
    const updated = await waitForAuditRow(app, adminToken, 'member.updated');
    expect(updated.details).toMatchObject({
      fields: ['firstName'],
      changes: { firstName: 'Петруха' },
    });

    await request(app.getHttpServer())
      .patch(`/v1/members/${memberId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'blocked' })
      .expect(200);
    const blocked = await waitForAuditRow(
      app,
      adminToken,
      'member.status_changed',
    );
    expect(blocked.details).toMatchObject({ from: 'active', to: 'blocked' });
  });

  it('promotion lifecycle rows carry title, status, changes and clone source', async () => {
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Двойные баллы',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(201);

    const created = await waitForAuditRow(app, adminToken, 'promotion.created');
    expect(created.details).toMatchObject({
      after: {
        title: 'Двойные баллы',
        status: 'draft',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      },
    });

    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Тройные баллы' })
      .expect(200);
    const updated = await waitForAuditRow(app, adminToken, 'promotion.updated');
    expect(updated.details).toMatchObject({
      changedFields: ['title'],
      before: { title: 'Двойные баллы', version: 1 },
      after: { title: 'Тройные баллы', version: 2 },
    });

    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    const statusChanged = await waitForAuditRow(
      app,
      adminToken,
      'promotion.status_changed',
    );
    expect(statusChanged.details).toMatchObject({
      from: 'draft',
      to: 'active',
    });

    await request(app.getHttpServer())
      .post(`/v1/promotions/${promotion.body.id}/clone`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    const cloned = await waitForAuditRow(app, adminToken, 'promotion.cloned');
    expect(cloned.details).toMatchObject({
      sourceId: promotion.body.id,
      sourceTitle: 'Тройные баллы',
      after: { title: 'Тройные баллы (копия)' },
    });
  });

  it('identity binding is audited without the pairing code; redemption request is audited', async () => {
    const requestCreated = await request(app.getHttpServer())
      .post('/v1/integrations/miniapp/identity-requests')
      .send({
        tenantSlug: 'prohook',
        initData: signedInitData(),
        phone: '79001112233',
      })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/v1/identity-requests/${requestCreated.body.requestId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Проверено в магазине' })
      .expect(200);

    const bound = await waitForAuditRow(app, adminToken, 'identity.bound');
    expect(bound.details).toMatchObject({
      provider: 'telegram',
      phone: '79001112233',
    });
    expect(bound.details).not.toHaveProperty('pairingCode');
    expect(bound.actor).toMatchObject({ login: 'ph-admin' });

    // Fund the account, then start a redemption — the request must be logged.
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000 })
      .expect(201);

    const started = await request(app.getHttpServer())
      .post('/v1/ops/redemptions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 100_000,
        pointsRequested: 30,
      })
      .expect(201);

    const requested = await waitForAuditRow(
      app,
      adminToken,
      'ops.redemption_requested',
    );
    expect(requested.entityType).toBe('redemption_request');
    expect(requested.entityId).toBe(started.body.id);
    expect(requested.actor).toMatchObject({ login: 'ph-cashier' });
    expect(requested.details).toMatchObject({
      memberId,
      pointsRequested: 30,
      purchaseAmountMinor: 100_000,
      storeId,
      channel: 'telegram',
    });
  });

  it('RFM settings save is audited with the new values', async () => {
    await request(app.getHttpServer())
      .post('/v1/admin/rfm/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ days: 90, mode: 'auto' })
      .expect(201);

    const row = await waitForAuditRow(app, adminToken, 'rfm.settings_saved');
    expect(row.entityType).toBe('tenant');
    expect(row.entityId).toBe(tenantId);
    expect(row.actor).toMatchObject({ login: 'ph-admin' });
    expect(row.details).toMatchObject({ days: 90, mode: 'auto' });
  });

  it('employee administration rows carry login and fullName, never the password', async () => {
    const created = await request(app.getHttpServer())
      .post('/v1/employees')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        login: 'ph-manager',
        password: PASSWORD,
        fullName: 'Manager Pete',
        role: 'manager',
      })
      .expect(201);

    const row = await waitForAuditRow(app, adminToken, 'employee.created');
    expect(row.details).toMatchObject({
      login: 'ph-manager',
      fullName: 'Manager Pete',
      role: 'manager',
    });
    expect(JSON.stringify(row.details)).not.toContain(PASSWORD);

    await request(app.getHttpServer())
      .patch(`/v1/employees/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'disabled' })
      .expect(200);
    const status = await waitForAuditRow(
      app,
      adminToken,
      'employee.status_changed',
    );
    expect(status.details).toMatchObject({
      login: 'ph-manager',
      from: 'active',
      to: 'disabled',
    });
  });

  it('action filter matches a substring and treats % and _ literally', async () => {
    // Ensure the fire-and-forget row from beforeEach has landed.
    await waitForAuditRow(app, adminToken, 'member.created');

    const partial = await request(app.getHttpServer())
      .get('/v1/audit-logs?action=member.cre')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(partial.body.total).toBeGreaterThanOrEqual(1);
    const partialItems = partial.body.items as (AuditRow & {
      tenantId: string;
    })[];
    expect(partialItems.every((row) => row.action.includes('member.cre'))).toBe(
      true,
    );
    // Tenant filters still apply to the partial search.
    expect(partialItems.every((row) => row.tenantId === tenantId)).toBe(true);

    // Wildcards must be literal: no action contains a real '%' or '_'.
    const percent = await request(app.getHttpServer())
      .get(`/v1/audit-logs?action=${encodeURIComponent('member%created')}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(percent.body.total).toBe(0);

    const underscore = await request(app.getHttpServer())
      .get(`/v1/audit-logs?action=${encodeURIComponent('member_created')}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(underscore.body.total).toBe(0);
  });

  it('global super admin poll/sync keep entityId null and the scope in details', async () => {
    await employees.create({
      login: 'root',
      password: PASSWORD,
      fullName: 'Root Admin',
      role: 'super_admin',
      tenantId: null,
    });
    const rootToken = await login(app, 'root');

    await request(app.getHttpServer())
      .post('/v1/moysklad/poll')
      .set('Authorization', `Bearer ${rootToken}`)
      .expect(201);
    const poll = await waitForAuditRow(app, rootToken, 'moysklad.poll_run');
    expect(poll.entityType).toBe('tenant');
    expect(poll.entityId).toBeNull();
    expect(poll.details).toMatchObject({ scope: 'all' });
    expect(poll.actor).toMatchObject({ login: 'root', fullName: 'Root Admin' });

    await request(app.getHttpServer())
      .post('/v1/teyca/sync')
      .set('Authorization', `Bearer ${rootToken}`)
      .send({})
      .expect(200);
    const sync = await waitForAuditRow(app, rootToken, 'teyca.sync_run');
    expect(sync.entityType).toBe('tenant');
    expect(sync.entityId).toBeNull();
    expect(sync.details).toMatchObject({ scope: 'all' });
  });

  it('skips no-op versions, filters one promotion history and audits archive', async () => {
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Одно и то же',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(201);
    const id = promotion.body.id as string;

    const noop = await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Одно и то же' })
      .expect(200);
    expect(noop.body.version).toBe(1);
    const noopRows = await request(app.getHttpServer())
      .get('/v1/audit-logs?action=promotion.updated')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(noopRows.body.total).toBe(0);

    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Новое название' })
      .expect(200);
    const updated = await waitForAuditRow(app, adminToken, 'promotion.updated');

    const filtered = await request(app.getHttpServer())
      .get(
        `/v1/audit-logs?entityType=promotion&entityId=${id}&action=promotion.updated&actorId=${updated.actorId}&from=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.items[0].details).toMatchObject({
      before: { title: 'Одно и то же' },
      after: { title: 'Новое название' },
      changedFields: ['title'],
    });
    await request(app.getHttpServer())
      .get(`/v1/audit-logs?entityId=${id}&from=not-a-date`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(400);

    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'archived' })
      .expect(200);
    const archived = await waitForAuditRow(
      app,
      adminToken,
      'promotion.archived',
    );
    expect(archived.details).toMatchObject({
      from: 'draft',
      to: 'archived',
      reason: 'manual',
    });
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Запрещено' })
      .expect(409);
  });

  it('writes system audit for automatic activation and completion', async () => {
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Автоматическая',
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(201);
    const id = promotion.body.id as string;
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'scheduled' })
      .expect(200);
    await promotions.runLifecycleSweep();
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update promotions set ends_at = now() - interval '1 minute' where id = ${id}`;
    await client.end();
    await promotions.runLifecycleSweep();

    const history = await request(app.getHttpServer())
      .get(
        `/v1/audit-logs?entityType=promotion&entityId=${id}&action=promotion.status_changed&limit=20`,
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(history.body.total).toBe(3);
    expect(history.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorType: 'system',
          details: expect.objectContaining({
            to: 'active',
            reason: 'start_date_reached',
          }),
        }),
        expect.objectContaining({
          actorType: 'system',
          details: expect.objectContaining({
            to: 'finished',
            reason: 'end_date_reached',
          }),
        }),
      ]),
    );
  });

  it('rolls back promotion creation when its required audit insert fails', async () => {
    const audit = app.get(AuditService);
    const spy = vi
      .spyOn(audit, 'recordTx')
      .mockRejectedValueOnce(new Error('forced audit failure'));
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Не должна сохраниться',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(500);
    spy.mockRestore();
    const list = await request(app.getHttpServer())
      .get('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(list.body).toHaveLength(0);
  });
});
