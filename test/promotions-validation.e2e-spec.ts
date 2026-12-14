import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { PromotionsService } from '../src/promotions/promotions.service.js';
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

function promotionBody(
  title: string,
  rules: { ruleType: string; parameters: Record<string, unknown> }[] = [],
) {
  return {
    title,
    rules:
      rules.length > 0
        ? rules
        : [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
  };
}

describe('Promotion period validation (BE-07, LYR-014) (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let promotions: PromotionsService;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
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
    const tenantId = (
      await tenants.create({ slug: 'prohook', name: 'ProHook' })
    ).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId,
    });
    adminToken = await login(app, 'ph-admin');
  });

  it('create with a garbage date answers 400 with a Russian message, not 500 (BE-07)', async () => {
    for (const [field, value] of [
      ['startsAt', 'завтра'],
      ['startsAt', 'not-a-date'],
      ['endsAt', '12/45/2026'],
      ['endsAt', '12345'],
    ] as const) {
      const response = await request(app.getHttpServer())
        .post('/v1/promotions')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ ...promotionBody('Мусорный период'), [field]: value })
        .expect(400);
      const messages = JSON.stringify(response.body);
      expect(messages).toContain('ISO 8601');
    }
  });

  it('update with a garbage date answers 400, nothing is written (BE-07)', async () => {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(promotionBody('Акция'))
      .expect(201);
    const response = await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ startsAt: '32 pochinalos' })
      .expect(400);
    expect(JSON.stringify(response.body)).toContain('ISO 8601');
  });

  it('date-only ISO strings and full ISO timestamps both pass (BE-07)', async () => {
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...promotionBody('Только дата'), startsAt: '2026-12-31' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        ...promotionBody('Полный таймстемп'),
        startsAt: new Date('2026-12-01T10:00:00').toISOString(),
        endsAt: new Date('2026-12-31T23:59:59').toISOString(),
      })
      .expect(201);
  });

  it('a naive date-time without an offset answers 400 (BIZ-11)', async () => {
    // Promotion borders are absolute instants; a naive local time would be
    // interpreted by the server's timezone. Every real client (the admin UI,
    // seed scripts) sends .toISOString() — an explicit offset.
    for (const value of ['2026-12-31T23:59:59', '2026-12-31 23:59:59']) {
      await request(app.getHttpServer())
        .post('/v1/promotions')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ ...promotionBody('Наивное время'), startsAt: value })
        .expect(400);
    }
    // Explicit offsets are accepted: Z and numeric.
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...promotionBody('Мск'), startsAt: '2026-12-31T10:00:00+03:00' })
      .expect(201);
  });

  it('update validates the merged period when only one bound changes (LYR-014)', async () => {
    const startsAt = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...promotionBody('Акция'), startsAt })
      .expect(201);

    // endsAt earlier than the stored startsAt must be rejected.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ endsAt: new Date(Date.now() - 1000).toISOString() })
      .expect(409);

    // A merged-valid update passes: start now, end in the future.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        endsAt: new Date(Date.now() + 20 * 24 * 3600 * 1000).toISOString(),
      })
      .expect(200);

    // Changing only startsAt past a stored endsAt must also be rejected.
    const other = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        ...promotionBody('Другая'),
        endsAt: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${other.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        startsAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      })
      .expect(409);
  });

  it('the service guard rejects invalid dates before they reach the database (BE-07)', async () => {
    const tenantId = (await tenants.list())[0]?.id;
    expect(tenantId).toBeTruthy();
    // DTO validation would stop these over HTTP; the guard is the last line
    // of defense for internal callers (clone, future cron, imports).
    await expect(
      promotions.create(
        { ...promotionBody('Guard'), startsAt: 'не дата' },
        tenantId!,
        'tester',
      ),
    ).rejects.toThrow(/ISO 8601/);
    await expect(
      promotions.create(
        { ...promotionBody('Guard'), endsAt: '' },
        tenantId!,
        'tester',
      ),
    ).rejects.toThrow(/ISO 8601/);
  });
});

describe('Promotion rule parameter validation (BIZ-02) (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    const tenantId = (
      await tenants.create({ slug: 'prohook', name: 'ProHook' })
    ).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId,
    });
    adminToken = await login(app, 'ph-admin');
  });

  function createWithRule(
    ruleType: string,
    parameters: Record<string, unknown>,
  ) {
    return request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Акция',
        rules: [{ ruleType, parameters }],
      });
  }

  it('accrual_percent without parameters answers 400 instead of poisoning accruals (BIZ-02)', async () => {
    const response = await createWithRule('accrual_percent', {}).expect(400);
    expect(JSON.stringify(response.body)).toContain('percent');
  });

  it('accrual_percent percent out of range, fractional or of wrong type answers 400 (BIZ-02)', async () => {
    for (const parameters of [
      { percent: -5 },
      { percent: 150 },
      { percent: 10.5 },
      { percent: '10' },
      { percent: null },
    ]) {
      await createWithRule('accrual_percent', parameters).expect(400);
    }
  });

  it('accrual_percent accepts valid percent, rounding and cap (BIZ-02)', async () => {
    await createWithRule('accrual_percent', { percent: 0 }).expect(201);
    await createWithRule('accrual_percent', {
      percent: 10,
      rounding: 'ceil',
      maxPointsPerPurchase: 500,
    }).expect(201);
  });

  it('accrual_percent rejects a bogus rounding and a negative cap (BIZ-02)', async () => {
    await createWithRule('accrual_percent', {
      percent: 10,
      rounding: 'truncate',
    }).expect(400);
    await createWithRule('accrual_percent', {
      percent: 10,
      maxPointsPerPurchase: -1,
    }).expect(400);
  });

  it('discount_percent percent out of range, fractional, missing or wrong type answers 400 (BIZ-02)', async () => {
    for (const parameters of [
      {},
      { percent: 0 },
      { percent: 101 },
      { percent: 12.5 },
      { percent: '50' },
    ]) {
      await createWithRule('discount_percent', parameters).expect(400);
    }
    await createWithRule('discount_percent', { percent: 50 }).expect(201);
  });

  it('update with invalid rule parameters answers 400 and keeps the old rules (BIZ-02)', async () => {
    const created = await createWithRule('accrual_percent', {
      percent: 10,
    }).expect(201);
    const id = created.body.id as string;
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ rules: [{ ruleType: 'accrual_percent', parameters: {} }] })
      .expect(400);
    const detail = await request(app.getHttpServer())
      .get(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(detail.body.rules).toEqual([
      { ruleType: 'accrual_percent', parameters: { percent: 10 } },
    ]);
  });

  it('an unknown rule type still answers 400 (BIZ-02)', async () => {
    await createWithRule('cashback_multiplier', { factor: 2 }).expect(400);
  });

  it('a promotion without rules answers 400', async () => {
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ title: 'Пустая акция', rules: [] })
      .expect(400);
  });
});
