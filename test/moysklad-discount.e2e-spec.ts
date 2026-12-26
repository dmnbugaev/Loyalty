import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { TenantsService } from '../src/tenants/tenants.service.js';
import { MOYSKLAD_FETCH } from '../src/imports/moysklad.client.js';
import { bootApp, truncateAll } from './helpers.js';

const PASSWORD = 'SuperSecret1!';
const WEBHOOK_SECRET = 'wh-discount-secret';

/** Entities the stub serves for follow-up pulls; keyed as "type/id". */
const entityStore = new Map<string, Record<string, unknown>>();

/** Every position PUT the stub accepted — the discount patch trail. */
let positionPuts: {
  entity: string;
  docId: string;
  positionId: string;
  body: Record<string, unknown>;
}[] = [];
let positionPutFailures = 0;
let positionPutFailureStatus = 500;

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

describe('MoySklad automatic receipt discounts (e2e, ADR 0016)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let ledger: LedgerService;
  let bunkerId: string;
  let adminToken: string;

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
          // Position rewrite (ADR 0027): keep price, set the discount
          // percent, recompute the document total like MoySklad does.
          const position =
            /\/entity\/(retaildemand|demand)\/([0-9a-f-]+)\/positions\/([0-9a-f-]+)\/?$/i.exec(
              url,
            );
          if (position && init?.method === 'PUT') {
            if (positionPutFailures > 0) {
              positionPutFailures -= 1;
              return {
                ok: false,
                status: positionPutFailureStatus,
                text: async () => 'forced position failure',
              };
            }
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
          // Entity pulls may carry a query string (expand=positions).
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
    ledger = app.get(LedgerService);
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
    positionPutFailures = 0;
    positionPutFailureStatus = 500;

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
  });

  /** A member arrived through the counterparty webhook (msCounterpartyId set). */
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

  async function createMappedStore(storeUuid: string): Promise<string> {
    const storeId = (
      await request(app.getHttpServer())
        .post('/v1/stores')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Бункер-1', address: 'ул. Лоя, 1', city: 'Саратов' })
        .expect(201)
    ).body.id as string;
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update stores set external_id = ${storeUuid} where id = ${storeId}`;
    await client.end();
    return storeId;
  }

  async function createDiscountPromotion(
    title: string,
    percent: number,
  ): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title,
        // Фикстуры чеков датированы прошлыми датами — явно стартуем раньше,
        // чтобы проверять механику скидки, а не правило «с момента активации».
        startsAt: '2026-12-01T00:00:00Z',
        rules: [{ ruleType: 'discount_percent', parameters: { percent } }],
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    return created.body.id as string;
  }

  /**
   * Fresh naive MoySklad moment (1 minute ago). The anti-phantom guard
   * (2026-12-17 incident) never patches receipts older than 30 minutes, so
   * discount fixtures must carry recent sale moments.
   */
  function freshMoment(): string {
    const d = new Date(Date.now() - 60_000);
    const pad = (value: number): string => String(value).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function putSale(
    saleId: string,
    cpId: string,
    storeUuid: string,
    positionId: string,
    price: number,
    discount?: number,
  ): void {
    const effective = Math.round((price * (100 - (discount ?? 0))) / 100);
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      name: '0001',
      moment: freshMoment(),
      sum: effective,
      agent: { meta: { href: href('counterparty', cpId) } },
      store: { meta: { href: href('store', storeUuid) } },
      positions: {
        rows: [
          {
            id: positionId,
            quantity: 1,
            price,
            ...(discount !== undefined ? { discount } : {}),
            assortment: {
              meta: {
                href: href('product', '77777777-7777-7000-8000-777777777777'),
              },
            },
          },
        ],
      },
    });
  }

  it('promotion discount lands in the MoySklad document, accrual follows the discounted sum', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444444';
    const positionId = '45454545-4545-7000-8000-454545454545';

    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    await createDiscountPromotion('Скидка 10%', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000); // 1000 ₽, no manual discount

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    // Accrual on the discounted 900 ₽ at the base 5% = 45 points.
    expect(sale.body.details[0]).toContain('accrued 45');

    expect(positionPuts).toHaveLength(1);
    expect(positionPuts[0]).toMatchObject({
      entity: 'retaildemand',
      docId: saleId,
      positionId,
      body: { discount: 10 },
    });

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`select points from ledger_entries`) as {
      points: number;
    }[];
    const applications = (await client`
      select count(*)::int as n from promotion_applications
      where ledger_entry_id is null and receipt_key = ${`ms:retaildemand:${saleId}`}
    `) as { n: number }[];
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(45);
    // Discount promotions land in promotion_applications with a null entry
    // and a receipt key (ADR 0023) — that is what per-member limits count.
    expect(applications[0].n).toBe(1);
    const discountAudit =
      (await client`select action, entity_id, details, event_key from audit_logs where action = 'promotion.discount_applied'`) as {
        action: string;
        entity_id: string;
        details: Record<string, unknown>;
        event_key: string;
      }[];
    expect(discountAudit).toHaveLength(1);
    expect(discountAudit[0].details).toMatchObject({
      promotionVersion: 1,
      kind: 'percent',
      percent: 10,
      totalPercent: 10,
      entity: 'retaildemand',
      documentId: saleId,
      patchedCount: 1,
      updatedSumMinor: 90_000,
    });
    await client.end();
  });

  it('redemption receipt is patched into the document but accrues nothing (ADR 0028)', async () => {
    const cpId = '22222222-2222-7000-8000-222222222221';
    const storeUuid = '33333333-3333-7000-8000-333333333334';
    const saleId = '44444444-4444-7000-8000-444444444446';
    const positionId = '45454545-4545-7000-8000-454545454546';

    await registerMember(cpId, '+7 927 200-40-60');
    const storeId = await createMappedStore(storeUuid);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    // Catalog headroom: sale 1000 ₽, MoySklad minimum 500 ₽.
    await client`
      insert into moysklad_products
        (tenant_id, external_id, name, data_hash, min_price_minor, sale_price_minor)
      values (${bunkerId}, '77777777-7777-7000-8000-777777777777', 'Pod', 'hash', 50000, 100000)`;
    // Redemption creation requires a bound messenger identity (stage C).
    await client`
      insert into member_identities (member_id, tenant_id, provider, provider_user_id, verified_at)
      select id, tenant_id, 'telegram', 'tg-' || id, now() from members
      where tenant_id = ${bunkerId} and external_refs->>'msCounterpartyId' = ${cpId}`;
    const memberRows = (await client`
      select id from members
      where tenant_id = ${bunkerId} and external_refs->>'msCounterpartyId' = ${cpId}`) as {
      id: string;
    }[];
    await client.end();
    const memberId = memberRows[0].id;

    // Seed 500 points and confirm a 300-point redemption (burn happens now).
    await request(app.getHttpServer())
      .post('/v1/ops/adjustments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ memberId, points: 500, reason: 'seed balance', idempotencyKey: 'redemption-no-earn-seed' })
      .expect(201);
    const created = await request(app.getHttpServer())
      .post('/v1/ops/redemptions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ memberId, storeId, purchaseAmountMinor: 100_000, pointsRequested: 300 })
      .expect(201);
    await ledger.completeRedemption(created.body.id);

    putSale(saleId, cpId, storeUuid, positionId, 100_000); // 1000 ₽
    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(sale.body.details[0]).toContain('recorded without accrual');

    // The redemption discount landed in the document: 1000 ₽ → 700 ₽.
    expect(positionPuts).toHaveLength(1);
    expect(positionPuts[0]).toMatchObject({
      entity: 'retaildemand',
      docId: saleId,
      positionId,
      body: { discount: 30 },
    });

    // Ledger: the burned redemption only — no accrual entry on the receipt.
    const reader = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await reader`
      select entry_type, points from ledger_entries order by entry_type`) as {
      entry_type: string;
      points: number;
    }[];
    const purchases = (await reader`
      select amount_minor, external_ref from purchases`) as {
      amount_minor: number;
      external_ref: string;
    }[];
    const links = (await reader`
      select purchase_id from redemption_requests where id = ${created.body.id}`) as {
      purchase_id: string | null;
    }[];
    const stats = (await reader`
      select spend_minor from member_period_stats where member_id = ${memberId}`) as {
      spend_minor: number;
    }[];
    await reader.end();
    expect(entries).toHaveLength(2); // seed adjustment + redemption
    expect(entries.filter((entry) => entry.entry_type === 'accrual')).toHaveLength(0);
    expect(purchases).toHaveLength(1);
    expect(Number(purchases[0].amount_minor)).toBe(70_000);
    expect(purchases[0].external_ref).toBe(`ms:retaildemand:${saleId}`);
    expect(links[0].purchase_id).not.toBeNull();
    expect(Number(stats[0].spend_minor)).toBe(70_000);
  });

  it('a targeted percent discounts only its positions (XROS case)', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444448';
    const cart1 = '45454545-4545-7000-8000-454545454545';
    const cart2 = '46464646-4646-7000-8000-464646464646';
    const otherPosition = '47474747-4747-7000-8000-474747474747';
    const productUuid = '77777777-7777-7000-8000-777777777777';

    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'XROS картриджи от 2 шт — −50%',
        startsAt: '2026-12-01T00:00:00Z',
        rules: [
          {
            ruleType: 'discount_percent',
            parameters: { percent: 50, targetExternalIds: [productUuid] },
          },
        ],
        conditions: {
          products: { externalIds: [productUuid], minQtyTotal: 2 },
        },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    // The receipt: two cartridges of the targeted product + one unrelated.
    entityStore.set(`retaildemand/${saleId}`, {
      id: saleId,
      name: '0009',
      moment: freshMoment(),
      sum: 30_000,
      agent: { meta: { href: href('counterparty', cpId) } },
      store: { meta: { href: href('store', storeUuid) } },
      positions: {
        rows: [
          {
            id: cart1,
            quantity: 1,
            price: 10_000,
            assortment: { meta: { href: href('product', productUuid) } },
          },
          {
            id: cart2,
            quantity: 1,
            price: 10_000,
            assortment: { meta: { href: href('product', productUuid) } },
          },
          {
            id: otherPosition,
            quantity: 1,
            price: 10_000,
            assortment: {
              meta: { href: href('product', '88888888-8888-7000-8000-888888888888') },
            },
          },
        ],
      },
    });

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    // Only the two cartridges got −50%: sum = 5 000 + 5 000 + 10 000 = 20 000
    // kopecks (200 ₽) → base 5% accrues 10 points.
    expect(sale.body.details[0]).toContain('accrued 10');
    expect(positionPuts).toHaveLength(2);
    expect(
      positionPuts.every((put) => [cart1, cart2].includes(put.positionId)),
    ).toBe(true);
    expect(positionPuts.every((put) => put.body.discount === 50)).toBe(true);
  });

  it('replayed and updated notifications do not patch or accrue again', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444444';
    const positionId = '45454545-4545-7000-8000-454545454545';

    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    await createDiscountPromotion('Скидка 10%', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);

    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(positionPuts).toHaveLength(1);

    // The same notification again: accrual replay, no second patch.
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(positionPuts).toHaveLength(1);

    // The cashier deepens the discount manually (20% → 80 000 < 90 000):
    // Loya never raises the price — recompute-and-diff keeps it untouched.
    const doc = entityStore.get(`retaildemand/${saleId}`) as {
      sum: number;
      positions: { rows: { discount?: number }[] };
    };
    doc.positions.rows[0].discount = 20;
    doc.sum = 80_000;
    const updated = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId, 'UPDATE'))
      .expect(200);
    expect(updated.body).toMatchObject({ processed: 0, skipped: 1, errors: 0 });
    expect(positionPuts).toHaveLength(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const entries = (await client`select points from ledger_entries`) as {
      points: number;
    }[];
    await client.end();
    expect(entries).toHaveLength(1);
  });

  it('sale for a non-member counterparty is not discounted', async () => {
    const cpId = '99999999-9999-7000-8000-999999999999';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444445';
    const positionId = '45454545-4545-7000-8000-454545454545';

    await createMappedStore(storeUuid);
    await createDiscountPromotion('Скидка 10%', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);

    const response = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(response.body).toMatchObject({
      processed: 0,
      skipped: 1,
      errors: 0,
    });
    expect(positionPuts).toHaveLength(0);
  });

  it('the MoySklad minimum price floors the automatic discount', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444446';
    const positionId = '45454545-4545-7000-8000-454545454545';
    const productUuid = '77777777-7777-7000-8000-777777777777';

    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    await createDiscountPromotion('Скидка 10%', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);

    // The catalog knows this product cannot go below 950 ₽.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`
      insert into moysklad_products (tenant_id, external_id, name, article, min_price_minor, data_hash)
      values (${bunkerId}, ${productUuid}, 'Товар', 'T-1', 95_000, 'test')`;
    await client.end();

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    // Accrual on the floored 950 ₽ at 5% = 47 points.
    expect(sale.body.details[0]).toContain('accrued 47');
    expect(positionPuts).toHaveLength(1);
    expect(positionPuts[0].body.discount).toBe(5);
  });

  it('a legacy fractional discount is rejected without touching the sale', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444447';
    const positionId = '45454545-4545-7000-8000-454545454545';
    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    const promotionId = await createDiscountPromotion(
      'Повреждённая скидка',
      10,
    );
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update promotion_rules set parameters = '{"percent": 10.5}'::jsonb where promotion_id = ${promotionId}`;
    await client.end();
    putSale(saleId, cpId, storeUuid, positionId, 100_000);

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(sale.body.details[0]).toContain('accrued 50');
    expect(positionPuts).toHaveLength(0);
  });

  it('never patches a receipt older than the retro window even inside its promotion window', async () => {
    // The 2026-12-17 phantom-discount incident policy: a receipt older than
    // 30 minutes is charged in full at the till — patching it afterwards
    // would silently understate MoySklad revenue. The receipt below sits
    // inside the promotion window, but the guard still refuses the patch and
    // the accrual follows the full (un-discounted) sum.
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444448';
    const positionId = '45454545-4545-7000-8000-454545454545';
    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title: 'Акция на дату чека',
        startsAt: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
        endsAt: new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString(),
        rules: [{ ruleType: 'discount_percent', parameters: { percent: 10 } }],
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);
    // 7 days ago: inside the promotion window, far outside the retro window.
    const old = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const pad = (value: number): string => String(value).padStart(2, '0');
    const doc = entityStore.get(`retaildemand/${saleId}`)!;
    doc.moment = `${old.getFullYear()}-${pad(old.getMonth() + 1)}-${pad(old.getDate())} ${pad(old.getHours())}:${pad(old.getMinutes())}:00`;

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    // Accrual on the FULL 1000 ₽ at the base 5% — no discount landed.
    expect(sale.body.details[0]).toContain('accrued 50');
    expect(positionPuts).toHaveLength(0);
  });

  it('retries a failed discount without accruing until the price is corrected', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444449';
    const positionId = '45454545-4545-7000-8000-454545454545';
    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    const promotionId = await createDiscountPromotion('Скидка с retry', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);
    positionPutFailures = 6;

    const failed = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(failed.body.errors).toBe(1);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    expect(
      (await client`select count(*)::int as n from ledger_entries`)[0].n,
    ).toBe(0);
    const deliveries =
      await client`select id, status, attempts, dedupe_key from outbox_events where event_type = 'moysklad.discount_apply'`;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].dedupe_key).toContain(saleId);

    for (
      let attempt = 0;
      attempt < 80 && deliveries[0].attempts === 0;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const current =
        await client`select attempts from outbox_events where id = ${deliveries[0].id}`;
      deliveries[0].attempts = current[0]?.attempts ?? 0;
    }
    expect(deliveries[0].attempts).toBeGreaterThan(0);
    const prohookId = (
      await tenants.create({ slug: 'prohook', name: 'ProHook' })
    ).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'ProHook Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
    const otherToken = await login(app, 'ph-admin');
    await request(app.getHttpServer())
      .post(`/v1/moysklad/discount-deliveries/${deliveries[0].id}/retry`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
    positionPutFailures = 0;
    await request(app.getHttpServer())
      .post(`/v1/moysklad/discount-deliveries/${deliveries[0].id}/retry`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    let entries: { points: number }[] = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      entries = (await client`select points from ledger_entries`) as {
        points: number;
      }[];
      if (entries.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(45);
    const applied =
      await client`select count(*)::int as n from audit_logs where action = 'promotion.discount_applied' and entity_id = ${promotionId}`;
    const failedAudit =
      await client`select count(*)::int as n from audit_logs where action = 'promotion.discount_failed' and entity_id = ${promotionId}`;
    expect(applied[0].n).toBe(1);
    expect(failedAudit[0].n).toBeGreaterThanOrEqual(1);
    const activeDeliveries = await request(app.getHttpServer())
      .get('/v1/moysklad/discount-deliveries')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(activeDeliveries.body.items).toHaveLength(0);
    await client.end();
  });

  it('finishes a partially patched document without double-discounting the first position', async () => {
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444450';
    const firstPosition = '45454545-4545-7000-8000-454545454545';
    const secondPosition = '45454545-4545-7000-8000-454545454546';
    await registerMember(cpId, '+7 927 100-20-30');
    await createMappedStore(storeUuid);
    await createDiscountPromotion('Частичный патч', 10);
    putSale(saleId, cpId, storeUuid, firstPosition, 100_000);
    const doc = entityStore.get(`retaildemand/${saleId}`) as {
      sum: number;
      positions: { rows: Record<string, unknown>[] };
    };
    doc.positions.rows.push({
      id: secondPosition,
      quantity: 1,
      price: 100_000,
      assortment: {
        meta: { href: href('product', '77777777-7777-7000-8000-777777777777') },
      },
    });
    doc.sum = 200_000;
    positionPutFailures = 3;

    const failed = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${WEBHOOK_SECRET}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(failed.body.errors).toBe(1);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    expect(
      (await client`select count(*)::int as n from ledger_entries`)[0].n,
    ).toBe(0);
    let entries: { points: number }[] = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      entries = (await client`select points from ledger_entries`) as {
        points: number;
      }[];
      if (entries.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(entries).toHaveLength(1);
    expect(entries[0].points).toBe(90);
    expect(positionPuts).toHaveLength(2);
    const finalDoc = entityStore.get(`retaildemand/${saleId}`) as {
      positions: { rows: { discount?: number }[] };
    };
    expect(finalDoc.positions.rows.map((row) => row.discount)).toEqual([10, 10]);
    await client.end();
  });

  it('uses the same complete discount flow for ProHook', async () => {
    const prohookSecret = 'wh-prohook-discount-secret';
    process.env.MOYSKLAD_TOKEN_PROHOOK = 'ms-token';
    process.env.MOYSKLAD_WEBHOOK_SECRET_PROHOOK = prohookSecret;
    const prohookId = (
      await tenants.create({ slug: 'prohook', name: 'ProHook' })
    ).id;
    await employees.create({
      login: 'ph-discount-admin',
      password: PASSWORD,
      fullName: 'ProHook Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
    adminToken = await login(app, 'ph-discount-admin');
    bunkerId = prohookId;
    const baseRule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'ProHook Base 5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${baseRule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    const cpId = '11111111-1111-7000-8000-111111111111';
    const storeUuid = '33333333-3333-7000-8000-333333333333';
    const saleId = '44444444-4444-7000-8000-444444444451';
    const positionId = '45454545-4545-7000-8000-454545454545';
    entityStore.set(`counterparty/${cpId}`, {
      id: cpId,
      name: 'ProHook Member',
      actualMobilePhone: '+7 927 100-20-30',
      bonusProgram: { meta: { href: 'x' } },
    });
    await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${prohookSecret}`)
      .send(notify('counterparty', cpId))
      .expect(200);
    await createMappedStore(storeUuid);
    await createDiscountPromotion('ProHook скидка', 10);
    putSale(saleId, cpId, storeUuid, positionId, 100_000);

    const sale = await request(app.getHttpServer())
      .post(`/v1/webhooks/moysklad/${prohookSecret}`)
      .send(notify('retaildemand', saleId))
      .expect(200);
    expect(sale.body.details[0]).toContain('accrued 45');
    expect(positionPuts).toHaveLength(1);
    expect(positionPuts[0].body.discount).toBe(10);
  });
});
