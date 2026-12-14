import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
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

describe('Promotion store scoping (BE-08) (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let prohookId: string;
  let adminToken: string;
  let ownStoreId: string;
  let foreignStoreId: string;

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
    prohookId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    const bunkerId = (await tenants.create({ slug: 'bunker', name: 'Бункер' }))
      .id;

    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
    await employees.create({
      login: 'bn-admin',
      password: PASSWORD,
      fullName: 'Bunker Admin',
      role: 'tenant_admin',
      tenantId: bunkerId,
    });
    adminToken = await login(app, 'ph-admin');
    const bunkerToken = await login(app, 'bn-admin');

    ownStoreId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Своя', address: 'ул. Садовая, 4', city: 'Саратов' })
        .expect(201)
    ).body.id as string;
    foreignStoreId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${bunkerToken}`)
        .send({ name: 'Чужая', address: 'пр. Ленина, 1', city: 'Тверь' })
        .expect(201)
    ).body.id as string;
  });

  it("create with another network's store answers 404 and attaches nothing (BE-08)", async () => {
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Чужая точка',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
        storeIds: [foreignStoreId],
      })
      .expect(404);

    const list = await request(app.getHttpServer())
      .get('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(list.body).toHaveLength(0);
  });

  it('a mixed store list answers 404 like an unknown store (BE-08)', async () => {
    const response = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Смешанный список',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
        storeIds: [ownStoreId, foreignStoreId],
      })
      .expect(404);
    expect(response.body.message).toBe('Some stores do not exist');
  });

  it('update cannot smuggle a foreign store; the old scope stays intact (BE-08)', async () => {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Своя акция',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
        storeIds: [ownStoreId],
      })
      .expect(201);
    const id = created.body.id as string;

    await request(app.getHttpServer())
      .patch(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ storeIds: [ownStoreId, foreignStoreId] })
      .expect(404);

    const detail = await request(app.getHttpServer())
      .get(`/v1/promotions/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(detail.body.storeIds).toEqual([ownStoreId]);
  });

  it('clone of a promotion that holds a foreign store answers 404 (BE-08)', async () => {
    // Historic data planted outside the API: a promotion row plus a foreign
    // store attached directly in the database.
    const seeded = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'С сидом',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
      })
      .expect(201);
    const promotionId = seeded.body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`insert into promotion_stores (promotion_id, store_id) values (${promotionId}, ${foreignStoreId})`;
    await client.end();

    await request(app.getHttpServer())
      .post(`/v1/promotions/${promotionId}/clone`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
  });

  it('a promotion scoped to its own network store still works (BE-08)', async () => {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Своя точка',
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
        storeIds: [ownStoreId],
      })
      .expect(201);
    expect(created.body.storeIds).toEqual([ownStoreId]);
    expect(created.body.tenantId).toBe(prohookId);
  });
});
