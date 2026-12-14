import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import { TEYCA_FETCH } from '../src/integrations/teyca/teyca.client.js';
import { TeycaSyncService } from '../src/integrations/teyca/teyca-sync.service.js';
import { MOYSKLAD_FETCH } from '../src/imports/moysklad.client.js';
import { bootApp, truncateAll } from './helpers.js';

// Герметичность: пиним тестовые ключи, чтобы реальный .env не мешал.
process.env.TEYCA_API_KEY_PROHOOK = 'teyca-test-key';
process.env.TEYCA_TOKEN_IDENTIFIER_PROHOOK = 'loyalty-test';
process.env.TEYCA_SYNC_ENABLED = 'true';
process.env.MOYSKLAD_TOKEN_PROHOOK = 'ms-test-token';
delete process.env.MOYSKLAD_TOKEN_BUNKER;

const PASSWORD = 'SuperSecret1!';
const TEYCA_TOKEN = 't-ready';
const STORE_UUID = '11111111-1111-1111-1111-111111111111';
const STORE2_UUID = '44444444-4444-4444-4444-444444444444';

/** Одна карта Тейки: участник без связи с контрагентом МойСклада. */
const stubState: {
  passes: { user_id: number; bonus: number; phone: string }[];
} = {
  passes: [{ user_id: 301, bonus: 400, phone: '79271117700' }],
};

function teycaStub() {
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
              { identifier: 'loyalty-test', token: TEYCA_TOKEN, status: true },
            ],
          }),
      };
    }
    if (url.includes(`/v1/${TEYCA_TOKEN}/passes`)) {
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

/**
 * Мок МойСклада: два живых склада; поиск контрагента по телефону пуст; создание
 * контрагента всегда падает — outbox-воркер не должен «долинковать» участников
 * за время теста, иначе проверка блокеров становится гонкой.
 */
function moyskladStub() {
  return async (
    url: string,
    init?: { method?: string; headers?: Record<string, string> },
  ) => {
    if (init?.headers?.Authorization !== 'Bearer ms-test-token') {
      return { ok: false, status: 401, text: async () => 'unauthorized' };
    }
    if (init?.method === 'POST' && url.endsWith('/entity/counterparty')) {
      return {
        ok: false,
        status: 503,
        text: async () => 'counterparty creation disabled in test',
      };
    }
    if (url.includes('/entity/counterparty?')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ rows: [] }),
      };
    }
    if (url.includes('/entity/store?')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            rows: [
              { id: STORE_UUID, name: 'Главный', archived: false },
              { id: STORE2_UUID, name: 'Второй', archived: false },
            ],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ rows: [] }),
    };
  };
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

describe('Cutover readiness (e2e)', () => {
  let app: INestApplication<App>;
  let prohookId: string;
  let adminToken: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TEYCA_FETCH)
      .useValue(teycaStub())
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(moyskladStub())
      .compile();
    app = await bootApp(moduleRef);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    stubState.passes = [{ user_id: 301, bonus: 400, phone: '79271117700' }];

    const tenants = app.get(TenantsService);
    prohookId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    await tenants.create({ slug: 'bunker', name: 'Бункер' });
    const employees = app.get(EmployeesService);
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
    adminToken = await login(app, 'ph-admin');

    // Замапленный магазин + проход зеркала (создаст участника и отчёт синка).
    await request(app.getHttpServer())
      .post('/v1/stores')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Главный',
        address: 'ул. Садовая, 4',
        city: 'Саратов',
        externalId: STORE_UUID,
      })
      .expect(201);
    await app.get(TeycaSyncService).syncAll();
  });

  it('reports blockers: unlinked members, unmapped stores', async () => {
    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const prohook = response.body.tenants.find(
      (t: { tenantId: string }) => t.tenantId === prohookId,
    );
    expect(prohook).toBeDefined();
    expect(prohook.ready).toBe(false);

    // Участник из зеркала не связан с контрагентом → продажи не начислятся.
    expect(prohook.members.total).toBe(1);
    expect(prohook.members.withoutMsCounterparty).toBe(1);
    expect(prohook.members.withoutSamples).toEqual(['79271117700']);

    // Второй склад МойСклад не замаплен в stores.
    expect(prohook.stores.mapped).toBe(1);
    expect(prohook.stores.unmapped).toEqual([
      { id: STORE2_UUID, name: 'Второй' },
    ]);

    // Зеркало включено, последний проход сохранён, дрейфа нет.
    expect(prohook.mirror.configured).toBe(true);
    expect(prohook.mirror.enabled).toBe(true);
    expect(prohook.mirror.lastSyncReport?.passes).toBe(1);
    expect(prohook.mirror.drift.mismatchCount).toBe(0);
    expect(prohook.mirror.drift.mirrorSum).toBe(400);
    expect(prohook.mirror.drift.balanceSum).toBe(400);

    expect(prohook.ledger.mismatchCount).toBe(0);
    expect(prohook.blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('msCounterpartyId'),
        expect.stringContaining('stores/sync'),
      ]),
    );
  });

  it('turns green when members are linked and all stores mapped', async () => {
    // Закрываем оба блокера напрямую: связь контрагента + второй склад.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update members set external_refs = jsonb_set(external_refs, '{msCounterpartyId}', '"cp-ready"'::jsonb)`;
    await client.end();
    await request(app.getHttpServer())
      .post('/v1/stores')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Второй',
        address: 'ул. Вторая, 2',
        city: 'Саратов',
        externalId: STORE2_UUID,
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const prohook = response.body.tenants.find(
      (t: { tenantId: string }) => t.tenantId === prohookId,
    );
    expect(prohook.ready).toBe(true);
    expect(prohook.blockers).toEqual([]);
    expect(prohook.members.withoutMsCounterparty).toBe(0);
    expect(prohook.stores.unmapped).toEqual([]);
    expect(prohook.stores.mapped).toBe(2);
  });

  it('blocks readiness when several members share one MoySklad counterparty', async () => {
    await request(app.getHttpServer())
      .post('/v1/members')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ phone: '79001112233', firstName: 'Дубликат' })
      .expect(201);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update members set external_refs = jsonb_set(external_refs, '{msCounterpartyId}', '"cp-duplicate"'::jsonb)`;
    await client.end();
    await request(app.getHttpServer())
      .post('/v1/stores')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Второй',
        address: 'ул. Вторая, 2',
        city: 'Саратов',
        externalId: STORE2_UUID,
      })
      .expect(201);

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const prohook = response.body.tenants[0];
    expect(prohook.ready).toBe(false);
    expect(prohook.members.duplicateMsCounterparty).toBe(1);
    expect(prohook.blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('Дубли msCounterpartyId')]),
    );
  });

  it('drift appears in blockers while the mirror is enabled', async () => {
    // Баланс ушёл от зеркала (например, кассир списал в Лое до cutover).
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update accounts set balance_points = 350
      where member_id in (select id from members where external_refs->>'teycaUserId' = '301')`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const prohook = response.body.tenants[0];
    expect(prohook.mirror.drift.mismatchCount).toBe(1);
    expect(prohook.blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('Дрейф зеркала')]),
    );
  });

  it('blocks readiness after a partial mirror run', async () => {
    stubState.passes = [
      ...stubState.passes,
      { user_id: 302, bonus: 25, phone: '79271117701' },
    ];
    await app.get(TeycaSyncService).syncAll({ maxPasses: 1 });

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('неполный или сохранён старой версией'),
      ]),
    );
  });

  it('blocks readiness for skipped Teyca phones', async () => {
    stubState.passes = [
      ...stubState.passes,
      { user_id: 302, bonus: 25, phone: 'not-a-phone' },
    ];
    await app.get(TeycaSyncService).syncAll();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('карт с некорректным телефоном'),
      ]),
    );
  });

  it('blocks readiness when the source contains duplicate card ids', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update system_settings set value = jsonb_set(value, '{duplicateCards}', '1')
      where key = 'teyca:lastSyncReport'`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('дубликатов карт в источнике')]),
    );
  });

  it('blocks readiness for an empty mirror', async () => {
    stubState.passes = [];
    await app.get(TeycaSyncService).syncAll();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('зеркало Тейки пусто')]),
    );
  });

  it('does not trust a legacy sync report without completeness evidence', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update system_settings set value = value - 'complete'
      where key = 'teyca:lastSyncReport'`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('неполный или сохранён старой версией'),
      ]),
    );
  });

  it('blocks readiness when one Teyca card is mirrored on two members', async () => {
    await request(app.getHttpServer())
      .post('/v1/members')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ phone: '79001112233', firstName: 'Дубликат карты' })
      .expect(201);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update members
      set external_refs = jsonb_set(external_refs, '{teycaBalances}', '{"301": 400}'::jsonb, true)`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].mirror.duplicateTeycaCards).toBe(1);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('Дубли карт Тейки')]),
    );
  });

  it('does not treat a historical teycaUserId as an active duplicate after a move', async () => {
    await request(app.getHttpServer())
      .post('/v1/members')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ phone: '79001112233', firstName: 'Новый владелец' })
      .expect(201);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update members set external_refs = '{"teycaUserId":"301"}'::jsonb
      where external_refs->>'teycaUserId' = '301'`;
    await client`
      update members set external_refs = '{"teycaBalances":{"301":400}}'::jsonb
      where phone = '79001112233'`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].mirror.duplicateTeycaCards).toBe(0);
    expect(response.body.tenants[0].blockers).not.toEqual(
      expect.arrayContaining([expect.stringContaining('Дубли карт Тейки')]),
    );
  });

  it('blocks readiness when the last complete mirror report is stale', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update system_settings
      set value = jsonb_set(value, '{ranAt}', to_jsonb((now() - interval '25 hours')::text), true)
      where key = 'teyca:lastSyncReport'`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(response.body.tenants[0].blockers).toEqual(
      expect.arrayContaining([expect.stringContaining('устарел')]),
    );
  });

  it('reports failed MoySklad counterparty outbox events as blockers', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      update outbox_events set status = 'failed'
      where event_type = 'member.sync_moysklad'`;
    await client.end();

    const response = await request(app.getHttpServer())
      .get('/v1/cutover/readiness')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const prohook = response.body.tenants[0];
    expect(prohook.blockers).toEqual(
      expect.arrayContaining([
        expect.stringContaining('failed outbox-события member.sync_moysklad'),
      ]),
    );
    expect(prohook.members.failedMoyskladSync).toBe(1);
  });

  it('requires authentication and forbids foreign tenants', async () => {
    await request(app.getHttpServer()).get('/v1/cutover/readiness').expect(401);
    await request(app.getHttpServer())
      .get(
        `/v1/cutover/readiness?tenantId=00000000-0000-0000-0000-000000000000`,
      )
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(403);
  });
});
