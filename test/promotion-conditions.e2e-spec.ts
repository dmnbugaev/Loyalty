import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import { MOYSKLAD_FETCH } from '../src/imports/moysklad.client.js';
import { bootApp, truncateAll } from './helpers.js';

const PASSWORD = 'SuperSecret1!';
const WEBHOOK_SECRET = 'wh-conditions-secret';

/**
 * Receipt-level promotion conditions and limits (ADR 0023): product lists
 * with per-item quantity thresholds, purchase weekdays, per-member limits,
 * fixed-point accruals with their own burn period.
 */

const entityStore = new Map<string, Record<string, unknown>>();
let positionPuts: {
  entity: string;
  docId: string;
  positionId: string;
  body: Record<string, unknown>;
}[] = [];

function href(type: string, id: string): string {
  return `https://api.moysklad.ru/api/remap/1.2/entity/${type}/${id}`;
}

function notify(
  type: string,
  id: string,
  action = 'CREATE',
): Record<string, unknown> {
  return { events: [{ meta: { type, href: href(type, id) }, action }] };
}

const CARTRIDGE_A = 'aaaaaaaa-1111-7000-8000-aaaaaaaaaaaa';
const CARTRIDGE_B = 'bbbbbbbb-2222-7000-8000-bbbbbbbbbbbb';
/** MoySklad warehouse uuid the sales reference (must be hex for href parsing). */
const SALE_STORE_UUID = 'e0000000-0000-7000-8000-00000000000e';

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

describe('Promotion receipt conditions and limits (e2e, ADR 0023)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let bunkerId: string;
  let adminToken: string;
  let storeId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MOYSKLAD_FETCH)
      .useValue(
        async (
          url: string,
          init?: {
            method?: string;
            headers: Record<string, string>;
            body?: string;
          },
        ) => {
          if (init?.headers.Authorization !== 'Bearer ms-token') {
            return { ok: false, status: 401, text: async () => 'unauthorized' };
          }
          const position =
            /\/entity\/(retaildemand|demand)\/([0-9a-f-]+)\/positions\/([0-9a-f-]+)\/?$/i.exec(
              url,
            );
          if (position && init?.method === 'PUT') {
            const [, entity, docId, positionId] = position;
            const doc = entityStore.get(`${entity}/${docId}`) as
              | {
                  sum: number;
                  positions: {
                    rows: {
                      id: string;
                      quantity?: number;
                      price: number;
                      discount?: number;
                    }[];
                  };
                }
              | undefined;
            if (!doc)
              return { ok: false, status: 404, text: async () => 'not found' };
            const row = doc.positions.rows.find(
              (candidate) => candidate.id === positionId,
            );
            if (!row)
              return { ok: false, status: 404, text: async () => 'not found' };
            const body = JSON.parse(init.body ?? '{}') as {
              discount?: number;
            };
            row.discount = body.discount;
            positionPuts.push({ entity, docId, positionId, body });
            doc.sum = doc.positions.rows.reduce(
              (sum, candidate) =>
                sum +
                Math.round(
                  (candidate.price * (100 - (candidate.discount ?? 0))) / 100,
                ) *
                  (candidate.quantity ?? 1),
              0,
            );
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify(row),
            };
          }
          const match = /\/entity\/([a-z]+)\/([0-9a-f-]+)\/?(\?.*)?$/i.exec(
            url,
          );
          if (match && entityStore.has(`${match[1]}/${match[2]}`)) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify(entityStore.get(`${match[1]}/${match[2]}`)),
            };
          }
          return { ok: false, status: 404, text: async () => 'not found' };
        },
      )
      .compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
  });

  afterAll(async () => {
    await app.close();
    delete process.env.MOYSKLAD_TOKEN_BUNKER;
    delete process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER;
    delete process.env.MOYSKLAD_TOKEN_PROHOOK;
    delete process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK;
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    entityStore.clear();
    positionPuts = [];

    process.env.MOYSKLAD_TOKEN_BUNKER = 'ms-token';
    process.env.MOYSKLAD_WEBHOOK_SECRET_BUNKER = WEBHOOK_SECRET;
    bunkerId = (await tenants.create({ slug: 'bunker', name: 'Бункер' })).id;

    await employees.create({
      login: 'b-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId: bunkerId,
    });
    adminToken = await login(app, 'b-admin');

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

    storeId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Бункер-1', address: 'ул. Лоя, 1', city: 'Саратов' })
        .expect(201)
    ).body.id as string;
  });

  async function registerMember(cpId: string, phone: string): Promise<void> {
    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: 'Смирнов Алексей',
      actualMobilePhone: phone,
      bonusProgram: { meta: { href: 'x' } },
    });
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('counterparty', cpId))
      .expect(200);
  }

  /** Sale with two positions: `qtyA` of cartridge A, `qtyB` of cartridge B. */
  /**
   * Fresh naive MoySklad moment (1 minute ago). The anti-phantom guard
   * (2026-12-17 incident) never patches receipts older than 30 minutes.
   */
  function freshMoment(): string {
    const d = new Date(Date.now() - 60_000);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function putSale(
    saleId: string,
    cpId: string,
    moment: string,
    qtyA: number,
    qtyB: number,
  ): void {
    const positions = [
      {
        id: 'c0c0c0c0-3333-7000-8000-cccccccccaaa',
        quantity: qtyA,
        price: 199_000,
        assortment: { meta: { href: href('product', CARTRIDGE_A) } },
      },
      {
        id: 'c0c0c0c0-3333-7000-8000-cccccccccaabb',
        quantity: qtyB,
        price: 150_000,
        assortment: { meta: { href: href('product', CARTRIDGE_B) } },
      },
    ].filter((position) => position.quantity > 0);
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      name: '0042',
      moment,
      sum: positions.reduce(
        (sum, position) => sum + position.price * position.quantity,
        0,
      ),
      agent: { meta: { href: href('counterparty', cpId) } },
      store: { meta: { href: href('store', SALE_STORE_UUID) } },
      positions: { rows: positions },
    });
  }

  /** The mapped Loya store mirrors the sale's warehouse uuid. */
  async function mapSaleStoreUuid(): Promise<string> {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${SALE_STORE_UUID} where id = ${storeId}`;
    await client.end();
    return storeId;
  }

  async function createPromotion(payload: Record<string, unknown>): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      // Чеки фикстур датированы прошлыми датами — стартуем явно раньше,
      // чтобы проверять условия акции, а не правило «с момента активации».
      .send({ startsAt: '2026-12-01T00:00:00Z', ...payload })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    return created.body.id as string;
  }

  it('rejects invalid conditions and limits on save', async () => {
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохие условия',
        conditions: { unknown: true },
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 5 } }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохое количество',
        conditions: { products: { externalIds: [CARTRIDGE_A], minQtyPerItem: 0 } },
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 5 } }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохой лимит',
        limits: { perMember: { count: 0 } },
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 5 } }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохой день недели',
        conditions: { daysOfWeek: [8] },
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 5 } }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохая скидка',
        rules: [{ ruleType: 'discount_fixed', parameters: { amountMinor: 0 } }],
      })
      .expect(400);
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Плохое начисление',
        rules: [{ ruleType: 'accrual_fixed', parameters: { points: 0 } }],
      })
      .expect(400);
  });

  it('50₽ fixed discount fires on 2 pcs of one SKU but not on 1+1 of two SKUs', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    await registerMember(cpId, '+7 927 100-20-30');
    await mapSaleStoreUuid();
    await createPromotion({
      title: 'Картриджи от 2 шт — 50 ₽',
      conditions: {
        products: { externalIds: [CARTRIDGE_A, CARTRIDGE_B], minQtyPerItem: 2 },
      },
      rules: [
        {
          ruleType: 'discount_fixed',
          parameters: {
            amountMinor: 5_000,
            targetExternalIds: [CARTRIDGE_A],
          },
        },
      ],
    });

    // 2 pcs of cartridge A: the trigger matches, A loses 50 ₽, B is untouched.
    putSale('44444444-4444-7000-8000-444444444444', cpId, freshMoment(), 2, 1);
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', '44444444-4444-7000-8000-444444444444'))
      .expect(200);
    expect(positionPuts).toHaveLength(1);
    expect(positionPuts[0]).toMatchObject({
      positionId: 'c0c0c0c0-3333-7000-8000-cccccccccaaa',
      // 199 000 → 194 000 expressed as the position discount percent (ADR 0027).
      body: { discount: 2.512563 },
    });

    // 1 + 1 of two different SKUs: no trigger, no discount.
    putSale('44444444-4444-7000-8000-444444444445', cpId, freshMoment(), 1, 1);
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', '44444444-4444-7000-8000-444444444445'))
      .expect(200);
    expect(positionPuts).toHaveLength(1);
  });

  it('accrual_fixed grants its points with a 90-day burn override', async () => {
    const cpId = '11111111-1111-7000-8000-111111111112';
    await registerMember(cpId, '+7 927 100-20-31');
    await mapSaleStoreUuid();
    await createPromotion({
      title: '200 бонусов за картридж',
      conditions: { products: { externalIds: [CARTRIDGE_A], minQtyPerItem: 1 } },
      rules: [
        { ruleType: 'accrual_fixed', parameters: { points: 200, expiresAfterDays: 90 } },
      ],
    });

    putSale('44444444-4444-7000-8000-444444444446', cpId, '2026-12-09 12:00:00', 1, 0);
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', '44444444-4444-7000-8000-444444444446'))
      .expect(200);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`select points from ledger_entries where entry_type = 'accrual'`) as {
      points: number;
    }[];
    expect(entries).toHaveLength(1);
    // Promotions override the base rule: fixed 200, no base percent added.
    expect(entries[0].points).toBe(200);
    const lots = (await client`select expires_at from point_lots`) as {
      expires_at: string;
    }[];
    expect(lots).toHaveLength(1);
    const expected = new Date(
      new Date('2026-12-09 12:00:00').getTime() + 90 * 24 * 60 * 60 * 1000,
    );
    expect(new Date(lots[0].expires_at).getTime()).toBe(expected.getTime());
    await client.end();
  });

  it('per-member all_time limit applies the promotion once', async () => {
    const cpId = '11111111-1111-7000-8000-111111111113';
    await registerMember(cpId, '+7 927 100-20-32');
    await mapSaleStoreUuid();
    await createPromotion({
      title: 'Приветственные 10% — раз за всё время',
      limits: { perMember: { count: 1, period: 'all_time' } },
      rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
    });

    putSale('44444444-4444-7000-8000-444444444447', cpId, '2026-12-09 12:00:00', 1, 0);
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', '44444444-4444-7000-8000-444444444447'))
      .expect(200);
    putSale('44444444-4444-7000-8000-444444444448', cpId, '2026-12-10 12:00:00', 1, 0);
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', '44444444-4444-7000-8000-444444444448'))
      .expect(200);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`
      select le.points, le.rule_snapshot->>'ruleType' as rule
      from ledger_entries le where le.entry_type = 'accrual'
      order by le.created_at
    `) as { points: number; rule: string }[];
    expect(entries).toHaveLength(2);
    // 1990 ₽ at 10% = 199 points while the promotion applies.
    expect(entries[0]).toMatchObject({ points: 199, rule: 'promotion.accrual_percent' });
    // The second receipt falls back to the base 5% (99.5 → floor 99) — the
    // limit is spent. The base-rule snapshot carries no ruleType label.
    expect(entries[1].points).toBe(99);
    expect(entries[1].rule).toBeNull();
    const applications = (await client`
      select count(*)::int as n from promotion_applications
    `) as { n: number }[];
    expect(applications[0].n).toBe(1);
    await client.end();
  });

  it('daysOfWeek gates the promotion by the purchase day in the network timezone', async () => {
    const cpId = '11111111-1111-7000-8000-111111111115';
    await registerMember(cpId, '+7 927 100-20-35');
    const memberId = await memberIdByPhone('+7 927 100-20-35');
    await createPromotion({
      title: 'Среда 10%',
      conditions: { daysOfWeek: [3] },
      rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
    });

    // Wednesday 2026-12-09 → the promotion pays 10%; Thursday → base 5%.
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        externalRef: 'rmk-wed-1',
        purchasedAt: '2026-12-09T12:00:00Z',
      })
      .expect(201);
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        externalRef: 'rmk-thu-1',
        purchasedAt: '2026-12-10T12:00:00Z',
      })
      .expect(201);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`
      select points from ledger_entries where entry_type = 'accrual' order by created_at
    `) as { points: number }[];
    expect(entries).toHaveLength(2);
    // Wednesday: 10% promotion. Thursday: the base 5%.
    expect(entries[0].points).toBe(100);
    expect(entries[1].points).toBe(50);
    await client.end();
  });

  it('RMK preview mirrors product conditions from the basket', async () => {
    await registerMember('11111111-1111-7000-8000-111111111114', '+7 927 100-20-33');
    const memberId = await memberIdByPhone('+7 927 100-20-33');
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [productA] = (await client`
      insert into moysklad_products (tenant_id, external_id, name, data_hash)
      values (${bunkerId}, ${CARTRIDGE_A}, 'Картридж A', 'h1') returning id
    `) as { id: string }[];
    const [productB] = (await client`
      insert into moysklad_products (tenant_id, external_id, name, data_hash)
      values (${bunkerId}, ${CARTRIDGE_B}, 'Картридж B', 'h2') returning id
    `) as { id: string }[];
    await client.end();

    await createPromotion({
      title: 'Два картриджа — +10%',
      conditions: { products: { externalIds: [CARTRIDGE_A], minQtyPerItem: 2 } },
      rules: [{ ruleType: 'accrual_percent', parameters: { percent: 10 } }],
    });

    // Basket with 2 pcs of cartridge A: the promotion applies.
    const hit = await request(app.getHttpServer())
      .post('/v1/ops/accruals/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        basket: [
          { productId: productA.id, qty: 2, unitPriceMinor: 199_000 },
        ],
      })
      .expect(200);
    expect(hit.body).toMatchObject({
      source: 'promotion',
      points: 100, // 1000 ₽ × 10% = 100 points
      ruleType: 'promotion.accrual_percent',
    });

    // Basket without the trigger quantity: the base rule stays.
    const miss = await request(app.getHttpServer())
      .post('/v1/ops/accruals/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        memberId,
        storeId,
        amountMinor: 100_000,
        basket: [
          { productId: productA.id, qty: 1, unitPriceMinor: 199_000 },
          { productId: productB.id, qty: 1, unitPriceMinor: 150_000 },
        ],
      })
      .expect(200);
    expect(miss.body).toMatchObject({ source: 'rule', points: 50 });
  });

  /** Resolves a registered member id through the admin search API. */
  async function memberIdByPhone(phone: string): Promise<string> {
    const search = await request(app.getHttpServer())
      .get(`/v1/members/search?phone=${encodeURIComponent(phone)}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    return search.body.items[0].id as string;
  }
});
