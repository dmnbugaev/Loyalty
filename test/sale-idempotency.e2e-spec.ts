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
 * Sale-commit idempotency (РМК retry safety): one logical sale carries one
 * stable (idempotencyKey, externalRef) pair; any retry after a lost response
 * must be a server-side replay — one purchase, one accrual entry, the
 * monthly spend counted once, and the linked redemption staying linked.
 */
describe('Sale commit idempotency (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let ledger: LedgerService;
  let members: MembersService;
  let tenantId: string;
  let storeId: string;
  let adminToken: string;
  let cashierToken: string;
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
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    storeId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' })
        .expect(201)
    ).body.id as string;
    await employees.setStoreAccess(cashier.id, [storeId]);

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

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      values (${memberId}, (select tenant_id from members where id = ${memberId}), 'telegram', ${`tg-${memberId.slice(0, 8)}`}, now())`;
    await client.end();
  });

  function saleCall(body: Record<string, unknown>) {
    return request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send(body);
  }

  async function dbRows<T>(
    query: (client: postgres.Sql) => Promise<T>,
  ): Promise<T> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    try {
      return await query(client);
    } finally {
      await client.end();
    }
  }

  it('a sale retry with the same key/ref replays: one purchase, one accrual, redemption stays linked', async () => {
    // Seed balance, then a confirmed redemption the sale will spend.
    await saleCall({
      memberId,
      storeId,
      amountMinor: 100_000,
      externalRef: 'СИД-SEED',
    }).expect(201);
    const redemption = await request(app.getHttpServer())
      .post('/v1/ops/redemptions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId,
        purchaseAmountMinor: 100_000,
        pointsRequested: 30,
      })
      .expect(201);
    await ledger.completeRedemption(redemption.body.id);

    const sale = {
      memberId,
      storeId,
      amountMinor: 100_000,
      externalRef: 'РМК-20261211-0001',
      idempotencyKey: 'rmk-sale-0001-abcde',
      redemptionRequestId: redemption.body.id,
    };
    const first = await saleCall(sale).expect(201);
    expect(first.body.replay).toBe(false);
    expect(first.body.points).toBe(50);

    // The lost-response retry: identical key and receipt.
    const retry = await saleCall(sale).expect(201);
    expect(retry.body.replay).toBe(true);
    expect(retry.body.points).toBe(50);
    expect(retry.body.entry.id).toBe(first.body.entry.id);

    const state = await dbRows(async (client) => {
      const purchases = (await client`
        select id from purchases where tenant_id = ${tenantId}`) as {
        id: string;
      }[];
      const accruals = (await client`
        select id from ledger_entries where entry_type = 'accrual' and account_id = ${accountId}`) as {
        id: string;
      }[];
      const stats = (await client`
        select purchases_count from member_period_stats where member_id = ${memberId}`) as {
        purchases_count: number;
      }[];
      const request = (await client`
        select status, purchase_id from redemption_requests where id = ${redemption.body.id}`) as {
        status: string;
        purchase_id: string | null;
      }[];
      return { purchases, accruals, stats, request };
    });
    // Two purchases total: the seed sale and the retried one (not three).
    expect(state.purchases).toHaveLength(2);
    expect(state.accruals).toHaveLength(2);
    expect(state.stats[0].purchases_count).toBe(2);
    // The redemption stayed confirmed and linked to the single sale purchase.
    expect(state.request[0].status).toBe('confirmed');
    expect(state.request[0].purchase_id).toBe(state.purchases[1].id);

    // A linked redemption cannot be cancelled — the cashier is told to refund.
    await request(app.getHttpServer())
      .post(`/v1/ops/redemptions/${redemption.body.id}/cancel`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'Повтор после потери ответа' })
      .expect(409);
  });

  it('concurrent commits with the same key and receipt commit exactly once', async () => {
    const sale = {
      memberId,
      storeId,
      amountMinor: 60_000,
      externalRef: 'РМК-RACE-0002',
      idempotencyKey: 'rmk-sale-race-2',
    };
    const [a, b] = await Promise.all([saleCall(sale), saleCall(sale)]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(
      [a.body.replay, b.body.replay].sort((x, y) => Number(x) - Number(y)),
    ).toEqual([false, true]);

    const state = await dbRows(async (client) => {
      const purchases = (await client`select id from purchases`) as {
        id: string;
      }[];
      const entries = (await client`select id from ledger_entries`) as {
        id: string;
      }[];
      const stats = (await client`
        select purchases_count, spend_minor from member_period_stats where member_id = ${memberId}`) as {
        purchases_count: number;
        spend_minor: string;
      }[];
      return { purchases, entries, stats };
    });
    expect(state.purchases).toHaveLength(1);
    expect(state.entries).toHaveLength(1);
    expect(state.stats[0].purchases_count).toBe(1);
    expect(Number(state.stats[0].spend_minor)).toBe(60_000);
  });

  it('concurrent commits with a key but no receipt commit exactly once', async () => {
    const sale = {
      memberId,
      storeId,
      amountMinor: 40_000,
      idempotencyKey: 'rmk-sale-race-3',
    };
    const [a, b] = await Promise.all([saleCall(sale), saleCall(sale)]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(
      [a.body.replay, b.body.replay].sort((x, y) => Number(x) - Number(y)),
    ).toEqual([false, true]);

    const entries = await dbRows(
      async (client) =>
        (await client`select id from ledger_entries`) as { id: string }[],
    );
    expect(entries).toHaveLength(1);
  });

  it('rejects an idempotency key reused for a different member', async () => {
    await saleCall({
      memberId,
      storeId,
      amountMinor: 100_000,
      externalRef: 'РМК-KEY-0004',
      idempotencyKey: 'rmk-sale-key-4',
    }).expect(201);

    const other = await members.create({ phone: '79005556677' }, tenantId, 'import_teyca');

    await saleCall({
      memberId: other.member.id,
      storeId,
      amountMinor: 40_000,
      externalRef: 'РМК-KEY-0005',
      idempotencyKey: 'rmk-sale-key-4',
    }).expect(409);
  });

  it('a zero-points sale replays as zero, not as a conflict', async () => {
    // 5% of 10₽ rounds down to 0 points: no ledger entry, but the purchase
    // and the idempotency of the sale must survive a retry.
    const sale = {
      memberId,
      storeId,
      amountMinor: 1_000,
      externalRef: 'РМК-ZERO-0006',
      idempotencyKey: 'rmk-sale-zero-6',
    };
    const first = await saleCall(sale).expect(201);
    expect(first.body).toMatchObject({ replay: false, points: 0, entry: null });

    const retry = await saleCall(sale).expect(201);
    expect(retry.body).toMatchObject({ replay: true, points: 0, entry: null });

    const state = await dbRows(async (client) => {
      const purchases = (await client`select id from purchases`) as {
        id: string;
      }[];
      const entries = (await client`select id from ledger_entries`) as {
        id: string;
      }[];
      return { purchases, entries };
    });
    expect(state.purchases).toHaveLength(1);
    expect(state.entries).toHaveLength(0);
  });
});
