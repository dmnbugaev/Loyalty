import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import postgres from 'postgres';
import { AppModule } from '../src/app.module.js';
import { RateLimitService } from '../src/auth/rate-limit.service.js';
import { EmployeesService } from '../src/employees/employees.service.js';
import { PromotionsService } from '../src/promotions/promotions.service.js';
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

function promotionBody(
  title: string,
  percent: number,
  storeIds: string[] = [],
) {
  return {
    title,
    rules: [{ ruleType: 'accrual_percent', parameters: { percent } }],
    storeIds,
  };
}

describe('Promotions: 20 slots, lifecycle, accrual override (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let tenants: TenantsService;
  let promotions: PromotionsService;
  let members: MembersService;
  let prohookId: string;
  let bunkerId: string;
  let storeA: string;
  let storeB: string;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    tenants = app.get(TenantsService);
    promotions = app.get(PromotionsService);
    members = app.get(MembersService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();

    prohookId = (await tenants.create({ slug: 'prohook', name: 'ProHook' })).id;
    bunkerId = (await tenants.create({ slug: 'bunker', name: 'Бункер' })).id;
    await employees.create({
      login: 'ph-admin',
      password: PASSWORD,
      fullName: 'Admin',
      role: 'tenant_admin',
      tenantId: prohookId,
    });
    const cashier = await employees.create({
      login: 'ph-cashier',
      password: PASSWORD,
      fullName: 'Cashier',
      role: 'cashier',
      tenantId: prohookId,
    });
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    const stores = await Promise.all(
      [
        { name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' },
        { name: 'Вторая', address: 'ул. Вторая, 2', city: 'Саратов' },
      ].map((body) =>
        request(app.getHttpServer())
          .post('/v1/stores')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(body)
          .expect(201),
      ),
    );
    storeA = stores[0].body.id as string;
    storeB = stores[1].body.id as string;
    await employees.setStoreAccess(cashier.id, [storeA, storeB]);

    const rule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: '5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    const member = await members.create({ phone: '79001112233' }, prohookId, 'import_teyca');
    memberId = member.member.id;
  });

  it('cashier cannot manage promotions', async () => {
    await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send(promotionBody('Test', 10))
      .expect(403);
  });

  it('per-network slot limit of 20 active promotions is enforced', async () => {
    // The default is 100 per network (28.12); pin the setting to keep testing
    // the limit mechanics at a small number.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update system_settings set value = '{"maxActive": 20}'::jsonb where key = 'promotions.max_active'`;
    await client.end();

    const created: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const response = await request(app.getHttpServer())
        .post('/v1/promotions')
        .set('Authorization', `Bearer ${adminToken}`)
        .send(promotionBody(`Акция ${i}`, 10))
        .expect(201);
      created.push(response.body.id as string);
    }
    const extra = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(promotionBody('Лишняя', 10))
      .expect(201);

    // Activate all 20.
    for (const id of created) {
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${id}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'active' })
        .expect(200);
    }

    const slots = await request(app.getHttpServer())
      .get('/v1/promotions/slots')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(slots.body).toMatchObject({ max: 20, used: 20 });
    expect(slots.body.byTenant[0]).toMatchObject({
      tenantName: 'ProHook',
      active: 20,
    });

    // The 21st activation is rejected.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${extra.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(409);

    // Freeing a slot lets it through.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created[0]}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'finished' })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${extra.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    void bunkerId;
  });

  it('slot limit is configurable via system_settings without code changes', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update system_settings set value = '{"maxActive": 2}'::jsonb where key = 'promotions.max_active'`;
    await client.end();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const response = await request(app.getHttpServer())
          .post('/v1/promotions')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(promotionBody(`Акция ${i}`, 10))
          .expect(201);
        ids.push(response.body.id as string);
      }
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${ids[0]}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'active' })
        .expect(200);
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${ids[1]}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'active' })
        .expect(200);
      await request(app.getHttpServer())
        .patch(`/v1/promotions/${ids[2]}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'active' })
        .expect(409);
    } finally {
      const restore = postgres(process.env.DATABASE_URL!, { max: 1 });
      await restore`update system_settings set value = '{"maxActive": 100}'::jsonb where key = 'promotions.max_active'`;
      await restore.end();
    }
  });

  it('searches promotions by title and by the products they target or trigger on', async () => {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    // Catalog rows for the tenant: the search resolves names/articles to ids.
    const cartridgeId = 'ms-cartridge-1';
    const podId = 'ms-pod-2';
    const liquidId = 'ms-liquid-3';
    await client`
      insert into moysklad_products (tenant_id, external_id, name, article, data_hash)
      values
        (${prohookId}, ${cartridgeId}, 'Картридж Vaporesso XROS 0.8', 'XR-08', 'h1'),
        (${prohookId}, ${podId}, 'Под Elf Bar BC5000', 'EB-5000', 'h2'),
        (${prohookId}, ${liquidId}, 'Жидкость Bad Drip 50мл', 'BD-50', 'h3')`;
    await client.end();

    const make = async (
      title: string,
      body: Record<string, unknown>,
    ): Promise<string> => {
      const response = await request(app.getHttpServer())
        .post('/v1/promotions')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ title, ...body })
        .expect(201);
      return response.body.id as string;
    };
    const percentTarget = await make('Скидка на картриджи', {
      rules: [
        {
          ruleType: 'discount_percent',
          parameters: { percent: 10, targetExternalIds: [cartridgeId] },
        },
      ],
    });
    const trigger = await make('Баллы за поды', {
      rules: [{ ruleType: 'accrual_fixed', parameters: { points: 200 } }],
      conditions: { products: { externalIds: [podId], minQtyPerItem: 2 } },
    });
    const plain = await make('Обычная акция без товаров', {
      rules: [{ ruleType: 'accrual_percent', parameters: { percent: 7 } }],
    });

    const searchIds = async (query: string): Promise<string[]> => {
      const response = await request(app.getHttpServer())
        .get(`/v1/promotions?query=${encodeURIComponent(query)}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(200);
      return response.body.map((row: { id: string }) => row.id as string);
    };

    // By product name (partial, case-insensitive) → the discount promotion.
    expect(await searchIds('картридж')).toEqual([percentTarget]);
    // By article → the trigger promotion.
    expect(await searchIds('EB-5000')).toEqual([trigger]);
    // By pasted external id → the discount promotion.
    expect(await searchIds(cartridgeId)).toEqual([percentTarget]);
    // By title.
    expect(await searchIds('обычная')).toEqual([plain]);
    // Nothing matches.
    expect(await searchIds('несуществующий товар')).toEqual([]);
  });

  it('active promotion overrides the base accrual rule for its stores only', async () => {
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(promotionBody('Двойные баллы на Садовой', 10, [storeA]))
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    // Store A: promotion 10% → 100 points per 1000₽.
    const atPromo = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 100_000,
        externalRef: 'A-1',
      })
      .expect(201);
    expect(atPromo.body.points).toBe(100);
    expect(atPromo.body.entry.ruleSnapshot).toMatchObject({
      ruleType: 'promotion.accrual_percent',
      promotions: [{ promotionId: promotion.body.id, promotionVersion: 1 }],
    });

    // Store B: base 5% → 50 points, no promotion snapshot.
    const atBase = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeB,
        amountMinor: 100_000,
        externalRef: 'B-1',
      })
      .expect(201);
    expect(atBase.body.points).toBe(50);
    expect(atBase.body.entry.ruleSnapshot).toMatchObject({ name: '5%' });

    // Promotion application recorded with its version.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const applications =
      await client`select promotion_id, promotion_version, member_id from promotion_applications`;
    const audit =
      await client`select action, actor_type, details, event_key from audit_logs where action = 'promotion.accrual_applied'`;
    await client.end();
    expect(applications).toHaveLength(1);
    expect(audit).toHaveLength(1);
    expect(audit[0].details).toMatchObject({
      promotionVersion: 1,
      ledgerEntryId: atPromo.body.entry.id,
      memberId,
      storeId: storeA,
      amountMinor: 100_000,
      points: 100,
      totalEntryPoints: 100,
    });
    expect(audit[0].event_key).toBe(
      `promotion.accrual_applied:${atPromo.body.entry.id}:${promotion.body.id}`,
    );
  });

  it('lifecycle: scheduled auto-activates while slots last, expires by end date', async () => {
    const scheduled = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        ...promotionBody('Запланированная', 7),
        startsAt: new Date(Date.now() - 60_000).toISOString(),
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${scheduled.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'scheduled' })
      .expect(200);

    const sweep = await promotions.runLifecycleSweep();
    expect(sweep.activated).toBeGreaterThanOrEqual(1);

    // Now finish it by end date.
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update promotions set ends_at = now() - interval '1 minute' where id = ${scheduled.body.id}`;
    await client.end();
    const sweep2 = await promotions.runLifecycleSweep();
    expect(sweep2.finished).toBeGreaterThanOrEqual(1);

    const finished = await request(app.getHttpServer())
      .get(`/v1/promotions/${scheduled.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(finished.body.status).toBe('finished');
  });

  it('clone creates an independent draft; edits do not rewrite history', async () => {
    const original = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(promotionBody('Оригинал', 10))
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${original.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    // Accrue with v1 (10%).
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 100_000,
        externalRef: 'C-1',
      })
      .expect(201);

    // Edit the promotion to 20% — version bumps.
    const updated = await request(app.getHttpServer())
      .patch(`/v1/promotions/${original.body.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        rules: [{ ruleType: 'accrual_percent', parameters: { percent: 20 } }],
      })
      .expect(200);
    expect(updated.body.version).toBe(2);

    // New accrual applies the new version; the old entry keeps its snapshot.
    const second = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 100_000,
        externalRef: 'C-2',
      })
      .expect(201);
    expect(second.body.points).toBe(200);
    expect(second.body.entry.ruleSnapshot.promotions[0].promotionVersion).toBe(
      2,
    );

    const cloned = await request(app.getHttpServer())
      .post(`/v1/promotions/${original.body.id}/clone`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    expect(cloned.body.status).toBe('draft');
    expect(cloned.body.title).toContain('копия');
  });

  it('legacy fractional promotion parameters fall back to the base rule without breaking sales', async () => {
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(promotionBody('Повреждённая legacy-акция', 10))
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update promotion_rules set parameters = '{"percent": 10.5}'::jsonb where promotion_id = ${promotion.body.id}`;
    await client.end();

    const preview = await request(app.getHttpServer())
      .post('/v1/ops/accruals/preview')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000 })
      .expect(200);
    expect(preview.body).toMatchObject({
      source: 'rule',
      points: 50,
      promotions: [],
    });

    const accrual = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 100_000,
        externalRef: 'LEGACY-1',
      })
      .expect(201);
    expect(accrual.body.points).toBe(50);
    const rejectedClient = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rejected =
      await rejectedClient`select action, actor_type, details from audit_logs where action = 'promotion.rule_rejected'`;
    expect(rejected).toHaveLength(1);
    expect(rejected[0].actor_type).toBe('system');
    await rejectedClient.end();
  });

  it('selects accrual promotions at the purchase date rather than processing time', async () => {
    const startsAt = new Date(Date.now() + 24 * 3600 * 1000);
    const endsAt = new Date(Date.now() + 48 * 3600 * 1000);
    const promotion = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        ...promotionBody('Будущая акция', 10),
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${promotion.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const [account] =
      await client`select id from accounts where member_id = ${memberId}`;
    await client.end();

    const ledger = app.get(LedgerService);
    const during = await ledger.accrue({
      tenantId: prohookId,
      accountId: account.id,
      memberId,
      storeId: storeA,
      employeeId: null,
      amountMinor: 100_000,
      externalRef: 'DATE-DURING',
      purchasedAt: new Date(startsAt.getTime() + 60_000),
      source: 'system',
    });
    expect(during.points).toBe(100);
    const outside = await ledger.accrue({
      tenantId: prohookId,
      accountId: account.id,
      memberId,
      storeId: storeA,
      employeeId: null,
      amountMinor: 100_000,
      externalRef: 'DATE-OUTSIDE',
      purchasedAt: new Date(),
      source: 'system',
    });
    expect(outside.points).toBe(50);
  });
});

describe('Promotions: stacking and combination modes, ADR 0011 (e2e)', () => {
  let app: INestApplication<App>;
  let tenants: TenantsService;
  let employees: EmployeesService;
  let members: MembersService;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;
  let storeA: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    tenants = app.get(TenantsService);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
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
    const cashier = await employees.create({
      login: 'ph-cashier',
      password: PASSWORD,
      fullName: 'Cashier',
      role: 'cashier',
      tenantId,
    });
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    const rule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: '3%',
        ruleType: 'accrual_percent',
        parameters: { percent: 3 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    const store = await request(app.getHttpServer())
      .post('/v1/stores')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' })
      .expect(201);
    storeA = store.body.id as string;
    await employees.setStoreAccess(cashier.id, [storeA]);

    const member = await members.create({ phone: '79001112233' }, tenantId, 'import_teyca');
    memberId = member.member.id;
  });

  async function createActive(
    title: string,
    percent: number,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title,
        rules: [{ ruleType: 'accrual_percent', parameters: { percent } }],
        ...extra,
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    return created.body.id as string;
  }

  async function accrue(externalRef: string) {
    return request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId: storeA, amountMinor: 100_000, externalRef })
      .expect(201);
  }

  async function applicationRows(entryId: string) {
    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows =
      await client`select promotion_id from promotion_applications where ledger_entry_id = ${entryId} order by promotion_id`;
    await client.end();
    return rows as unknown as { promotion_id: string }[];
  }

  it('two all-mode promotions stack: percents add up, both applications recorded', async () => {
    const wednesday = await createActive('Среда 10%', 10, {
      combinationMode: 'all',
      priority: 1,
    });
    const double = await createActive('Двойной кешбэк 6%', 6, {
      combinationMode: 'all',
      priority: 2,
    });

    const accrual = await accrue('S-1');
    // 10% + 6% of 1000₽ = 100 + 60 = 160 points; base 3% is overridden.
    expect(accrual.body.points).toBe(160);
    const snapshot = accrual.body.entry.ruleSnapshot as {
      promotions: { promotionId: string; points: number }[];
    };
    expect(snapshot.promotions).toHaveLength(2);
    expect(snapshot.promotions[0]).toMatchObject({
      promotionId: wednesday,
      points: 100,
    });
    expect(snapshot.promotions[1]).toMatchObject({
      promotionId: double,
      points: 60,
    });

    const rows = await applicationRows(accrual.body.entry.id as string);
    expect(rows).toHaveLength(2);
  });

  it('an exclusive promotion suppresses everything else by priority', async () => {
    // Wednesday promo wins by priority; the all-mode double cashback is dropped.
    const wednesday = await createActive('Среда 10%', 10, {
      combinationMode: 'none',
      priority: 1,
    });
    const double = await createActive('Двойной кешбэк 6%', 6, {
      combinationMode: 'all',
      priority: 2,
    });

    const accrual = await accrue('S-2');
    expect(accrual.body.points).toBe(100);
    const snapshot = accrual.body.entry.ruleSnapshot as {
      promotions: { promotionId: string }[];
    };
    expect(snapshot.promotions).toHaveLength(1);
    expect(snapshot.promotions[0].promotionId).toBe(wednesday);
    expect(snapshot.promotions[0].promotionId).not.toBe(double);
    expect(await applicationRows(accrual.body.entry.id as string)).toHaveLength(
      1,
    );
  });

  it('selected mode stacks only with listed partners', async () => {
    const a = await createActive('A: только с B', 10, { priority: 1 });
    const partner = await createActive('B: со всеми', 6, {
      combinationMode: 'all',
      priority: 2,
    });
    const other = await createActive('C: посторонняя', 4, {
      combinationMode: 'all',
      priority: 3,
    });
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'selected', combinesWith: [partner] })
      .expect(200);

    const accrual = await accrue('S-3');
    // A stacks with B (listed, B=all), but C is not listed -> dropped.
    expect(accrual.body.points).toBe(160);
    const snapshot = accrual.body.entry.ruleSnapshot as {
      promotions: { promotionId: string }[];
    };
    expect(snapshot.promotions.map((p) => p.promotionId)).toEqual([a, partner]);
    void other;
  });

  it('equal priority: the older promotion wins deterministically', async () => {
    await createActive('Первая (старше)', 10, { combinationMode: 'none' });
    await createActive('Вторая (младше)', 6, { combinationMode: 'none' });

    const accrual = await accrue('S-4');
    expect(accrual.body.points).toBe(100);
    const snapshot = accrual.body.entry.ruleSnapshot as {
      promotions: { title: string }[];
    };
    expect(snapshot.promotions[0].title).toBe('Первая (старше)');
  });

  it('combined accrual never exceeds 100% of the purchase amount', async () => {
    await createActive('80%', 80, { combinationMode: 'all', priority: 1 });
    await createActive('Ещё 80%', 80, { combinationMode: 'all', priority: 2 });

    const accrual = await accrue('S-5');
    // 800 + 800 = 1600 raw, capped at 1000 points (100% of 1000₽).
    expect(accrual.body.points).toBe(1000);
  });

  it('full refund reverses a stacked accrual', async () => {
    await createActive('Среда 10%', 10, {
      combinationMode: 'all',
      priority: 1,
    });
    await createActive('Двойной кешбэк 6%', 6, {
      combinationMode: 'all',
      priority: 2,
    });
    const accrual = await accrue('S-6');
    expect(accrual.body.points).toBe(160);

    const refund = await request(app.getHttpServer())
      .post('/v1/ops/refunds')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        accrualEntryId: accrual.body.entry.id,
        reason: 'Возврат покупки',
      })
      .expect(201);
    expect(refund.body.points).toBe(-160);
  });

  it('combination settings roundtrip and validation errors', async () => {
    const a = await createActive('Акция А', 10);
    const b = await createActive('Акция Б', 6);
    const bunkerId = (await tenants.create({ slug: 'bunker', name: 'Бункер' }))
      .id;

    // combinesWith without selected mode -> 400.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinesWith: [b] })
      .expect(400);
    // selected without partners -> 400.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'selected' })
      .expect(400);
    // Unknown partner -> 400.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'selected', combinesWith: [bunkerId] })
      .expect(400);

    // Happy path: selected with partner, detail reflects it.
    const updated = await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'selected', combinesWith: [b] })
      .expect(200);
    expect(updated.body.combinationMode).toBe('selected');
    expect(updated.body.combinesWith).toEqual([b]);

    // Switching away clears partners.
    const cleared = await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'none' })
      .expect(200);
    expect(cleared.body.combinationMode).toBe('none');
    expect(cleared.body.combinesWith).toEqual([]);

    // Clone keeps the combination settings.
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${a}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ combinationMode: 'selected', combinesWith: [b] })
      .expect(200);
    const cloned = await request(app.getHttpServer())
      .post(`/v1/promotions/${a}/clone`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(201);
    expect(cloned.body.combinationMode).toBe('selected');
    expect(cloned.body.combinesWith).toEqual([b]);
  });
});

describe('Analytics (e2e)', () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let tenantId: string;
  let adminToken: string;
  let cashierToken: string;
  let cashierId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
    tenants = app.get(TenantsService);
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
  });

  it('computes real metrics from ledger data, scoped by tenant', async () => {
    const storeId = (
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
        name: '5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    const member = await members.create({ phone: '79001112233' }, tenantId, 'import_teyca');
    const memberId = member.member.id;

    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 200_000 })
      .expect(201);

    const overview = await request(app.getHttpServer())
      .get('/v1/admin/analytics')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(overview.body).toMatchObject({
      membersTotal: 1,
      membersNew: 1,
      accrualCount: 1,
      accrualPoints: 100,
      outstandingBalance: 100,
    });
    expect(overview.body.recentEntries).toHaveLength(1);
    expect(overview.body.recentEntries[0].phone).toBe('79001112233');

    // Cross-network isolation: Bunker admin sees zeros.
    const bunkerId = (await tenants.create({ slug: 'bunker', name: 'Бункер' }))
      .id;
    await employees.create({
      login: 'bn-admin',
      password: PASSWORD,
      fullName: 'Bunker Admin',
      role: 'tenant_admin',
      tenantId: bunkerId,
    });
    const bunkerOverview = await request(app.getHttpServer())
      .get('/v1/admin/analytics')
      .set('Authorization', `Bearer ${await login(app, 'bn-admin')}`)
      .expect(200);
    expect(bunkerOverview.body).toMatchObject({
      membersTotal: 0,
      accrualCount: 0,
    });
  });
});

describe('Accrual preview for the cashier workstation (e2e)', () => {
  let app: INestApplication<App>;
  let tenants: TenantsService;
  let employees: EmployeesService;
  let members: MembersService;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;
  let storeA: string;
  let storeB: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    tenants = app.get(TenantsService);
    employees = app.get(EmployeesService);
    members = app.get(MembersService);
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
    const cashier = await employees.create({
      login: 'ph-cashier',
      password: PASSWORD,
      fullName: 'Cashier',
      role: 'cashier',
      tenantId,
    });
    adminToken = await login(app, 'ph-admin');
    cashierToken = await login(app, 'ph-cashier');

    const rule = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: '5%',
        ruleType: 'accrual_percent',
        parameters: { percent: 5 },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    const stores = await Promise.all(
      [
        { name: 'Садовая', address: 'ул. Садовая, 4', city: 'Саратов' },
        { name: 'Вторая', address: 'ул. Вторая, 2', city: 'Саратов' },
      ].map((body) =>
        request(app.getHttpServer())
          .post('/v1/stores')
          .set('Authorization', `Bearer ${adminToken}`)
          .send(body)
          .expect(201),
      ),
    );
    storeA = stores[0].body.id as string;
    storeB = stores[1].body.id as string;
    await employees.setStoreAccess(cashier.id, [storeA, storeB]);

    const member = await members.create({ phone: '79001112233' }, tenantId, 'import_teyca');
    memberId = member.member.id;
  });

  function preview(storeId: string, amountMinor = 100_000) {
    return request(app.getHttpServer())
      .post('/v1/ops/accruals/preview')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor });
  }

  async function createActive(
    title: string,
    percent: number,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/v1/promotions')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        title,
        rules: [{ ruleType: 'accrual_percent', parameters: { percent } }],
        ...extra,
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/promotions/${created.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);
    return created.body.id as string;
  }

  it('preview mirrors the promotion override the accrual will pay', async () => {
    await createActive('Среда 10%', 10, {
      storeIds: [storeA],
      combinationMode: 'none',
      priority: 1,
    });

    const atPromo = await preview(storeA).expect(200);
    expect(atPromo.body).toMatchObject({
      source: 'promotion',
      ruleType: 'promotion.accrual_percent',
      points: 100,
      capped: false,
      cashbackPercent: null,
    });
    expect(atPromo.body.promotions).toEqual([
      {
        promotionId: expect.any(String),
        title: 'Среда 10%',
        percent: 10,
        fixedPoints: 0,
        expiresAfterDays: null,
        points: 100,
      },
    ]);

    // Store outside the promotion: base rule with its percent.
    const atBase = await preview(storeB).expect(200);
    expect(atBase.body).toMatchObject({
      source: 'rule',
      ruleType: 'accrual_percent',
      points: 50,
      percent: 5,
      promotions: [],
    });

    // The committed accrual pays exactly what the preview showed.
    const accrual = await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 100_000,
        externalRef: 'PV-1',
      })
      .expect(201);
    expect(accrual.body.points).toBe(atPromo.body.points);
  });

  it('stacked promotions sum up and preview reports the 100% cap', async () => {
    await createActive('Большая 70%', 70, {
      combinationMode: 'all',
      priority: 1,
    });
    await createActive('Ещё 60%', 60, { combinationMode: 'all', priority: 2 });

    const response = await preview(storeA, 100_000).expect(200);
    // 700 + 600 = 1300 raw points capped at 1000 (100% of 1000₽).
    expect(response.body.points).toBe(1000);
    expect(response.body.capped).toBe(true);
    expect(response.body.promotions).toHaveLength(2);
  });

  it('no promotions: preview returns the tiered percent including the current purchase', async () => {
    const five = await request(app.getHttpServer())
      .get('/v1/loyalty-rules?status=active')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${five.body[0].id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'archived' })
      .expect(200);
    const tiered = await request(app.getHttpServer())
      .post('/v1/loyalty-rules')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Loya tiered',
        ruleType: 'tiered_cashback',
        priority: 1,
        parameters: {
          basePercent: 3,
          stepMinor: 300_000,
          stepPercent: 1,
          tiers: [
            { key: 'friend', name: 'Друг', thresholdMinor: 0 },
            { key: 'insider', name: 'Свой', thresholdMinor: 1_000_000 },
            { key: 'boss', name: 'Босс', thresholdMinor: 2_000_000 },
          ],
        },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${tiered.body.id}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' })
      .expect(200);

    // Fresh member, 2000₽: spend incl. the purchase is 2000₽ → base 3% → 60.
    const first = await preview(storeA, 200_000).expect(200);
    expect(first.body).toMatchObject({
      source: 'rule',
      ruleType: 'tiered_cashback',
      points: 60,
      percent: 3,
      cashbackPercent: 3,
    });

    // Commit it, then preview 3000₽ more: spend incl. purchase 5000₽ → 4%.
    await request(app.getHttpServer())
      .post('/v1/ops/accruals')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        memberId,
        storeId: storeA,
        amountMinor: 200_000,
        externalRef: 'PV-2',
      })
      .expect(201);
    const second = await preview(storeA, 300_000).expect(200);
    expect(second.body).toMatchObject({
      source: 'rule',
      ruleType: 'tiered_cashback',
      points: 120,
      percent: 4,
      cashbackPercent: 4,
    });
  });

  it('preview requires auth and validates the store', async () => {
    await request(app.getHttpServer())
      .post('/v1/ops/accruals/preview')
      .send({ memberId, storeId: storeA, amountMinor: 100_000 })
      .expect(401);
    await preview('00000000-0000-7000-8000-000000000000').expect(403);
    await preview(storeA, 0).expect(400);
  });
});
