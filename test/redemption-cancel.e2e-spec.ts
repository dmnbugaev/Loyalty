import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { MembersService } from '../src/members/members.service.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import { bootApp, truncateAll } from './helpers.js';

const PASSWORD = 'SuperSecret1!';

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

/**
 * Cancelling redemption requests (ADR 0005, append-only): a pending request
 * closes without any ledger write; a CONFIRMED but not-yet-sold redemption
 * is cancelled with a compensating positive entry that returns the points
 * (approved rule change: the sale may fail after the buyer confirmed the
 * code, and the spent points must never strand). A redemption already linked
 * to a completed purchase belongs to the purchase refund flow instead.
 */
describe('Redemption cancellation (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let ledger: LedgerService;
  let members: MembersService;
  let tenantId: string;
  let storeId: string;
  let adminToken: string;
  let cashierToken: string;
  let cashierId: string;
  let memberId: string;
  let accountId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    ledger = app.get(LedgerService);
    members = app.get(MembersService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();

    tenantId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId,
    });
    const cashier = await employees.create({
      login: 'ph-cashier',
      password: PASSWORD,
      fullName: 'Cashier',
      role: 'cashier',
      tenantId,
    });
    cashierId = cashier.id;
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    storeId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' })
        .expect(201)
    ).body.id as string;
    await employees.setStoreAccess(cashierId, [storeId]);

    const rule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Base 5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5, rounding: 'floor' },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    const member = await members.create(
      { phone: '79001112233', firstName: 'Тест' },
      tenantId,
      'import_teyca',
    );
    memberId = member.member.id;
    accountId = member.account.id;

    // Redemptions require a bound messenger identity (stage C).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      values (${memberId}, (select tenant_id from members where id = ${memberId}), 'telegram', ${`tg-${memberId.slice(0, 8)}`}, now())`;
    await client.end();
  });

  type EntryRow = {
    id: string;
    entry_type: string;
    points: number;
    balance_before: number;
    balance_after: number;
    related_entry_id: string | null;
    redemption_request_id: string | null;
    employee_id: string | null;
    source: string;
    reason: string | null;
    rule_snapshot: { kind?: string } | null;
  };

  async function ledgerRows(): Promise<EntryRow[]> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      return (await client`
        select id, entry_type, points, balance_before, balance_after,
               related_entry_id, redemption_request_id, employee_id, source,
               reason, rule_snapshot
        from ledger_entries
        where account_id = ${accountId}
        order by created_at, id`) as EntryRow[];
    } finally {
      await client.end();
    }
  }

  async function accrueViaApi(amountMinor: number, ref: string) {
    const response = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor, externalRef: ref })
      .expect(201);
    return response.body as { points: number; entry: { id: string } | null };
  }

  async function createRedemption(pointsRequested: number): Promise<string> {
    const response = await request(app.getHttpServer())
      .post('/v1/ops/redemptions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 100_000,
        pointsRequested,
      })
      .expect(201);
    return response.body.id as string;
  }

  function cancelViaApi(requestId: string, reason: string) {
    return request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${requestId}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason });
  }

  async function cardBalance(): Promise<number> {
    const card = await request(app.getHttpServer())
      .get(`/v1/members/${memberId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    return card.body.account.balancePoints as number;
  }

  it('cancels a pending request without touching the ledger', async () => {
    await accrueViaApi(100_000, 'ОТМЕНА-P1'); // 50 points
    const requestId = await createRedemption(30);

    const cancelled = await cancelViaApi(
      requestId,
      'Покупатель передумал',
    ).expect(201);
    expect(cancelled.body.status).toBe('cancelled');
    expect(cancelled.body.cancelReason).toBe('Покупатель передумал');

    // No points ever moved: the ledger holds only the accrual.
    expect(await cardBalance()).toBe(50);
    const entries = await ledgerRows();
    expect(entries).toHaveLength(1);
    expect(entries[0].entry_type).toBe('accrual');

    // A cancelled request can no longer be completed.
    await expect(ledger.completeRedemption(requestId)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('cancels a confirmed request: compensating entry restores the balance, ledger stays append-only', async () => {
    await accrueViaApi(100_000, 'ОТМЕНА-C1'); // 50 points
    const requestId = await createRedemption(30);
    await ledger.completeRedemption(requestId); // sale failed AFTER this
    expect(await cardBalance()).toBe(20);

    const cancelled = await cancelViaApi(requestId, 'Продажа не прошла').expect(
      201,
    );
    expect(cancelled.body.status).toBe('cancelled');
    expect(await cardBalance()).toBe(50);

    const entries = await ledgerRows();
    expect(entries.map((row) => row.entry_type)).toEqual([
      'accrual',
      'redemption',
      'adjustment',
    ]);
    const [, redemption, compensation] = entries;

    // Append-only: the original redemption entry is untouched.
    expect(redemption.points).toBe(-30);
    expect(redemption.balance_before).toBe(50);
    expect(redemption.balance_after).toBe(20);

    // The compensation returns exactly the spent points, linked both ways.
    expect(compensation.points).toBe(30);
    expect(compensation.balance_before).toBe(20);
    expect(compensation.balance_after).toBe(50);
    expect(compensation.related_entry_id).toBe(redemption.id);
    expect(compensation.redemption_request_id).toBe(requestId);
    expect(compensation.employee_id).toBe(cashierId);
    expect(compensation.source).toBe('cashier_panel');
    expect(compensation.reason).toContain('Продажа не прошла');
    expect(compensation.rule_snapshot?.kind).toBe('redemption_cancel');

    // Balance = Σ entries = Σ active lots after the whole chain.
    const report = await ledger.reconciliation(tenantId);
    expect(report.mismatchCount).toBe(0);
    expect(report.lotsMismatchCount).toBe(0);
  });

  it('refuses to cancel a confirmed redemption already linked to a purchase', async () => {
    await accrueViaApi(100_000, 'ОТМЕНА-L1'); // 50 points
    const requestId = await createRedemption(20);
    await ledger.completeRedemption(requestId);

    // The cashier station completes the sale, linking the redemption to it.
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        externalRef: 'ОТМЕНА-L2',
        redemptionRequestId: requestId,
      })
      .expect(201);
    expect(await cardBalance()).toBe(80); // 50 − 20 + 50

    const denied = await cancelViaApi(
      requestId,
      'Попытка отменить привязанное',
    ).expect(409);
    expect(String(denied.body.message)).toContain('возврат');

    // Nothing moved: no compensation entry, the request stays confirmed —
    // the spent points of a completed sale are returned by the purchase
    // refund flow, not by cancellation.
    expect(await cardBalance()).toBe(80);
    const entries = await ledgerRows();
    expect(
      entries.filter((row) => row.entry_type === 'adjustment'),
    ).toHaveLength(0);

    const fresh = await request(app.getHttpServer())
      .get(`/v1/ops/redemptions/${requestId}`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .expect(200);
    expect(fresh.body.status).toBe('confirmed');
  });

  it('repeated cancel does not duplicate the compensation', async () => {
    await accrueViaApi(100_000, 'ОТМЕНА-R1'); // 50 points
    const requestId = await createRedemption(30);
    await ledger.completeRedemption(requestId);

    await cancelViaApi(requestId, 'Первая отмена').expect(201);
    expect(await cardBalance()).toBe(50);

    await cancelViaApi(requestId, 'Повторная отмена').expect(409);
    expect(await cardBalance()).toBe(50);

    const entries = await ledgerRows();
    expect(
      entries.filter((row) => row.entry_type === 'adjustment'),
    ).toHaveLength(1);

    // Exactly one audit record of the successful cancellation.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      let audit: { details: { compensated?: boolean } | null }[] = [];
      for (let i = 0; i < 50 && audit.length === 0; i += 1) {
        audit = (await client`
          select details from audit_logs
          where action = 'ops.redemption_cancelled' and entity_id = ${requestId}`) as typeof audit;
        if (audit.length === 0)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(audit).toHaveLength(1);
      expect(audit[0].details?.compensated).toBe(true);
    } finally {
      await client.end();
    }
  });

  it('two concurrent cancels write exactly one compensation', async () => {
    await accrueViaApi(100_000, 'ОТМЕНА-X1'); // 50 points
    const requestId = await createRedemption(30);
    await ledger.completeRedemption(requestId);
    expect(await cardBalance()).toBe(20);

    const [first, second] = await Promise.all([
      cancelViaApi(requestId, 'Гонка раз'),
      cancelViaApi(requestId, 'Гонка два'),
    ]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    expect(await cardBalance()).toBe(50);
    const entries = await ledgerRows();
    expect(
      entries.filter((row) => row.entry_type === 'adjustment'),
    ).toHaveLength(1);
  });
});
