import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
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

describe('Slot limit concurrency (BE-13) (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let promotions: PromotionsService;
  let adminToken: string;
  let client: postgres.Sql;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    promotions = app.get(PromotionsService);
    client = postgres(process.env.DATABASE_URL!, { max: 1 });
  });

  afterAll(async () => {
    await client.end();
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
    await client`update system_settings set value = '{"maxActive": 1}'::jsonb where key = 'promotions.max_active'`;
  });

  afterAll(async () => {
    const restore = postgres(process.env.DATABASE_URL!, { max: 1 });
    await restore`update system_settings set value = '{"maxActive": 100}'::jsonb where key = 'promotions.max_active'`;
    await restore.end();
  });

  function activate(id: string) {
    return request(app.getHttpServer())
      .patch(`/v1/promotions/${id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' });
  }

  it('two parallel activations at max-1: exactly one succeeds (BE-13)', async () => {
    const first = await createPromotion('Первая');
    const second = await createPromotion('Вторая');

    const [r1, r2] = await Promise.all([activate(first), activate(second)]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const slots = await request(app.getHttpServer())
      .get('/v1/promotions/slots')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(slots.body.used).toBe(1);
  });

  it('the same race through the lifecycle sweep keeps the limit (BE-13)', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const first = await createPromotion('Запланированная 1', past);
    const second = await createPromotion('Запланированная 2', past);
    for (const id of [first, second]) {
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${id}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'scheduled' })
        .expect(200);
    }

    const sweep = await promotions.runLifecycleSweep();
    expect(sweep.activated).toBe(1);
    expect(sweep.blocked).toBe(1);

    const slots = await request(app.getHttpServer())
      .get('/v1/promotions/slots')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(slots.body.used).toBe(1);
  });

  /** 28.12: the limit is per network — one network's promotions never eat
   *  another network's slots, even at maxActive=1. */
  it('slots are independent between networks', async () => {
    const bunkerTenant = (
      await tenants.create({ slug: 'bunker', name: 'Бункер' })
    ).id;
    await employees.create({
      login: 'bunker-admin',
      password: PASSWORD,
      fullName: 'Bunker Admin',
      role: 'tenant_admin',
      tenantId: bunkerTenant,
    });
    const bunkerToken = await login(app, 'bunker-admin');

    // ProHook's slot is taken.
    const prohookPromo = await createPromotion('ProHook активная');
    await activate(prohookPromo).expect(200);

    // Бункер's own activation must succeed despite the full platform count.
    const bunkerCreate = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${bunkerToken}`)
      .send({
        title: 'Бункер активная',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 5 } }],
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${bunkerCreate.body.id}/status`)
      .set('Authorization', `Bearer ${bunkerToken}`)
      .send({ status: 'active' })
      .expect(200);

    // And a second ProHook promotion is still blocked by ProHook's own limit.
    const secondProhook = await createPromotion('ProHook вторая');
    const response = await activate(secondProhook);
    expect(response.status).toBe(409);

    // Each network's scoped report shows only its own usage.
    const prohookSlots = await request(app.getHttpServer())
      .get('/v1/promotions/slots')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(prohookSlots.body.max).toBe(1);
    expect(prohookSlots.body.byTenant).toHaveLength(1);
    expect(prohookSlots.body.byTenant[0]).toMatchObject({
      tenantName: 'ProHook',
      active: 1,
    });

    const bunkerSlots = await request(app.getHttpServer())
      .get('/v1/promotions/slots')
      .set('Authorization', `Bearer ${bunkerToken}`)
      .expect(200);
    expect(bunkerSlots.body.byTenant).toHaveLength(1);
    expect(bunkerSlots.body.byTenant[0]).toMatchObject({
      tenantName: 'Бункер',
      active: 1,
    });
  });

  it('records one activation-blocked event per scheduling episode', async () => {
    const active = await createPromotion('Заняла слот');
    await activate(active).expect(200);
    const scheduled = await createPromotion(
      'Ждёт слот',
      new Date(Date.now() - 60_000).toISOString(),
    );
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${scheduled}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'scheduled' })
      .expect(200);

    await promotions.runLifecycleSweep();
    await promotions.runLifecycleSweep();
    const rows = await request(app.getHttpServer())
      .get(
        `/v1/audit-logs?action=promotion.activation_blocked&entityId=${scheduled}`,
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(rows.body.total).toBe(1);
    expect(rows.body.items[0]).toMatchObject({
      actorType: 'system',
      details: { reason: 'active_slot_limit', to: 'active' },
    });
  });

  async function createPromotion(
    title: string,
    startsAt?: string,
  ): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title,
        ...(startsAt ? { startsAt } : {}),
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(201);
    return created.body.id as string;
  }

  it('activation fills startsAt only when absent; explicit values survive', async () => {
    // Без даты старта: активация ставит «сейчас» — акция не действует
    // задним числом на проведённые ранее чеки.
    const noStart = await createPromotion('Без даты старта');
    const before = new Date(Date.now() - 5000);
    const activated = await activate(noStart);
    expect(activated.status).toBe(200);
    const afterNoStart = await request(app.getHttpServer())
      .get(`/v1/promotions/${noStart}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(afterNoStart.body.startsAt).toBeTruthy();
    expect(new Date(afterNoStart.body.startsAt).getTime()).toBeGreaterThan(
      before.getTime(),
    );

    // Явная дата в прошлом сохраняется при активации и реактивации.
    // Слот maxActive=1 в этой спеке: сначала освобождаем.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${noStart}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'suspended' })
      .expect(200);
    const past = '2026-12-01T00:00:00Z';
    const explicit = await createPromotion('Явная дата', past);
    const activatedExplicit = await activate(explicit);
    expect(activatedExplicit.status).toBe(200);
    const afterExplicit = await request(app.getHttpServer())
      .get(`/v1/promotions/${explicit}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(new Date(afterExplicit.body.startsAt).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z',
    );

    // Будущая запланированная дата сохраняется.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${explicit}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'suspended' })
      .expect(200);
    const future = new Date(Date.now() + 60_000).toISOString();
    const scheduled = await createPromotion('Запланированная', future);
    const activatedFuture = await activate(scheduled);
    expect(activatedFuture.status).toBe(200);
    const afterScheduled = await request(app.getHttpServer())
      .get(`/v1/promotions/${scheduled}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(afterScheduled.body.startsAt).toBe(future);
  });
});
