import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MoyskladPollerService,
  pollTenantsFilter,
} from './moysklad-poller.service.js';
import { MoyskladWebhookService } from './moysklad-webhook.service.js';

describe('pollTenantsFilter', () => {
  afterEach(() => {
    delete process.env.MOYSKLAD_POLL_TENANTS;
  });

  it('returns null when unset or blank — poll every active network', () => {
    delete process.env.MOYSKLAD_POLL_TENANTS;
    expect(pollTenantsFilter()).toBeNull();
    process.env.MOYSKLAD_POLL_TENANTS = '   ';
    expect(pollTenantsFilter()).toBeNull();
  });

  it('parses a comma-separated slug list, trimming and lowercasing', () => {
    process.env.MOYSKLAD_POLL_TENANTS = ' Bunker , prohook ,, ';
    expect(pollTenantsFilter()).toEqual(new Set(['bunker', 'prohook']));
  });

  it('keeps an explicit empty set (poll nothing) — a visible choice', () => {
    process.env.MOYSKLAD_POLL_TENANTS = ',';
    expect(pollTenantsFilter()).toEqual(new Set());
  });
});

/* ---------------------------------------------------------------- */
/* Minimal Drizzle-shaped fakes (no database).                       */
/* ---------------------------------------------------------------- */

type Row = Record<string, unknown>;

/** A real Promise with the chain methods the services use attached. */
function selectReturning(rows: Row[]) {
  const promise = Promise.resolve(rows) as Promise<Row[]> & {
    from(): unknown;
    where(): unknown;
    limit(): unknown;
  };
  promise.from = () => promise;
  promise.where = () => promise;
  promise.limit = () => promise;
  return promise;
}

/**
 * Poller db: tenants select (fields without `value`) vs system_settings
 * select (fields with `value`); insert upserts into the in-memory map.
 */
function fakePollerDb(
  settings: Map<string, unknown>,
  tenantsList: Row[] = [{ id: 't1', slug: 'bunker' }],
) {
  return {
    select(fields: Row) {
      if ('value' in fields) {
        return selectReturning(
          [...settings.values()].map((value) => ({ value }) as Row),
        );
      }
      return selectReturning(tenantsList);
    },
    insert() {
      let stored: { key: string; value: unknown } | null = null;
      const promise = Promise.resolve() as Promise<void> & {
        values(v: { key: string; value: unknown }): unknown;
        onConflictDoUpdate(): unknown;
      };
      promise.values = (v) => {
        stored = v;
        return promise;
      };
      promise.onConflictDoUpdate = () => {
        settings.set(stored!.key, stored!.value);
        return promise;
      };
      return promise;
    },
  };
}

function fakeMoyskladLists(rowsByEntity: Record<string, Row[]>) {
  const calls: { entity: string; since: string }[] = [];
  return {
    calls,
    async *updatedSince(
      _slug: string,
      entity: string,
      since: string,
    ): AsyncGenerator<Row> {
      calls.push({ entity, since });
      for (const row of rowsByEntity[entity] ?? []) yield row;
    },
  };
}

function webhookStub() {
  return {
    syncCounterpartyRow: vi.fn(async () => 'member m1 registered'),
    syncSaleDoc: vi.fn(async () => 'accrued 100'),
    onSalesReturn: vi.fn(async () => 'skipped (return already compensated)'),
  };
}

function makePoller(
  settings: Map<string, unknown>,
  moysklad: ReturnType<typeof fakeMoyskladLists>,
  webhook: ReturnType<typeof webhookStub>,
) {
  return new MoyskladPollerService(
    fakePollerDb(settings) as never,
    moysklad as never,
    webhook as never,
  );
}

const CURSOR_KEY = 'moysklad_poller_cursor:bunker';

describe('MoyskladPollerService persisted cursors', () => {
  it('first-ever pass uses the 30-minute catchup and persists the max updated', async () => {
    const settings = new Map<string, unknown>();
    const moysklad = fakeMoyskladLists({
      counterparty: [{ id: 'cp1', updated: '2026-12-10 10:00:00' }],
      retaildemand: [{ id: 's1', updated: '2026-12-10 12:00:00' }],
      demand: [],
    });
    const poller = makePoller(settings, moysklad, webhookStub());

    const startedAt = Date.now();
    const report = await poller.pollOnce();

    // Every walk started ~30 minutes back — the first-ever catchup window.
    for (const call of moysklad.calls) {
      const sinceMs = new Date(`${call.since.replace(' ', 'T')}Z`).getTime();
      expect(sinceMs).toBeGreaterThanOrEqual(startedAt - 31 * 60_000);
      expect(sinceMs).toBeLessThanOrEqual(Date.now() - 29 * 60_000);
    }
    // The clean pass persisted the newest updated it saw.
    expect(settings.get(CURSOR_KEY)).toEqual({ cursor: '2026-12-10 12:00:00' });
    expect(report.tenants[0].cursor).toBe('2026-12-10 12:00:00');
  });

  it('a restarted poller resumes from the persisted cursor, not the catchup', async () => {
    // A row a previous process left behind: this instance must not fall back
    // to the 30-minute catchup and skip everything older than that.
    const settings = new Map<string, unknown>([
      [CURSOR_KEY, { cursor: '2026-12-10 12:00:00' }],
    ]);
    const moysklad = fakeMoyskladLists({
      counterparty: [],
      retaildemand: [],
      demand: [],
    });
    const poller = makePoller(settings, moysklad, webhookStub());

    await poller.pollOnce();

    expect(moysklad.calls.map((call) => call.since)).toEqual([
      '2026-12-10 12:00:00',
      '2026-12-10 12:00:00',
      '2026-12-10 12:00:00',
      '2026-12-10 12:00:00',
    ]);
    // Clean pass re-persists the cursor it started from (no rows seen).
    expect(settings.get(CURSOR_KEY)).toEqual({ cursor: '2026-12-10 12:00:00' });
  });

  it('a failed row holds the cursor — the next pass retries the same window', async () => {
    const settings = new Map<string, unknown>([
      [CURSOR_KEY, { cursor: '2026-12-10 12:00:00' }],
    ]);
    const moysklad = fakeMoyskladLists({
      counterparty: [],
      retaildemand: [{ id: 's1', updated: '2026-12-10 13:00:00' }],
      demand: [],
    });
    const webhook = webhookStub();
    webhook.syncSaleDoc.mockRejectedValueOnce(
      new Error('МойСклад API вернул HTTP 500'),
    );
    const poller = makePoller(settings, moysklad, webhook);

    const failed = await poller.pollOnce();
    expect(failed.tenants[0].sales.errors).toBe(1);
    // The cursor did NOT move past the failed window.
    expect(failed.tenants[0].cursor).toBe('2026-12-10 12:00:00');
    expect(settings.get(CURSOR_KEY)).toEqual({ cursor: '2026-12-10 12:00:00' });

    // Next pass walks the same window: the same row comes in again (the
    // ledger idempotency key absorbs the repeat on the accrual side).
    const retried = await poller.pollOnce();
    expect(webhook.syncSaleDoc).toHaveBeenCalledTimes(2);
    expect(retried.tenants[0].sales.processed).toBe(1);
    expect(retried.tenants[0].sales.errors).toBe(0);
    expect(settings.get(CURSOR_KEY)).toEqual({ cursor: '2026-12-10 13:00:00' });
  });

  it('terminal skips (not retryable errors) still advance the cursor', async () => {
    const settings = new Map<string, unknown>([
      [CURSOR_KEY, { cursor: '2026-12-10 12:00:00' }],
    ]);
    const moysklad = fakeMoyskladLists({
      counterparty: [],
      retaildemand: [{ id: 's1', updated: '2026-12-10 13:00:00' }],
      demand: [],
    });
    const webhook = webhookStub();
    // A genuinely terminal row: not in the bonus program — never accrues.
    webhook.syncSaleDoc.mockResolvedValue(
      'skipped (counterparty is not a member)',
    );
    const poller = makePoller(settings, moysklad, webhook);

    const report = await poller.pollOnce();
    expect(report.tenants[0].sales.skipped).toBe(1);
    expect(report.tenants[0].sales.errors).toBe(0);
    expect(settings.get(CURSOR_KEY)).toEqual({ cursor: '2026-12-10 13:00:00' });
  });
});

/* ---------------------------------------------------------------- */
/* Sale-before-member ordering (syncSaleDoc).                        */
/* ---------------------------------------------------------------- */

const STORE_UUID = '11111111-1111-1111-1111-111111111111';
const CP_UUID = '22222222-2222-2222-2222-222222222222';
const SALE_UUID = '33333333-3333-3333-3333-333333333333';

function saleDoc() {
  return {
    id: SALE_UUID,
    updated: '2026-12-10 12:00:00',
    moment: '2026-12-10 12:00:00',
    sum: 100_000,
    store: {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/store/${STORE_UUID}`,
      },
    },
    agent: {
      meta: {
        href: `https://api.moysklad.ru/api/remap/1.2/entity/counterparty/${CP_UUID}`,
      },
    },
  };
}

/** select() results are consumed in call order: stores → members → [members retry] → accounts. */
function fakeSelectDb(results: Row[][]) {
  const queue = [...results];
  return {
    select() {
      return selectReturning(queue.shift() ?? []);
    },
    update() {
      return {
        set() {
          return {
            where() {
              return {
                returning() {
                  return Promise.resolve([{ id: 'updated' }]);
                },
              };
            },
          };
        },
      };
    },
    execute: vi.fn(async () => undefined),
    transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
  };
}

function webhookDeps(
  counterparty: Row | null,
  importResult: {
    outcome: 'imported' | 'skipped' | 'conflict';
    memberId: string | null;
  } = {
    outcome: 'imported',
    memberId: 'm1',
  },
) {
  return {
    moysklad: {
      counterpartyById: vi.fn(async () => counterparty),
      saleDocumentById: vi.fn(async () => saleDoc()),
    },
    imports: {
      importOneCounterparty: vi.fn(async () => importResult),
    },
    ledger: { accrue: vi.fn(async () => ({ replay: false, points: 50 })) },
    discount: {
      applyForSaleDoc: vi.fn(async () => ({
        patchedCount: 0,
        updatedSumMinor: null,
        percent: 0,
        note: 'no active discount promotions',
      })),
    },
    redemption: {
      applyForSaleDoc: vi.fn(async (): Promise<{
        redemptionRequestId: string | null;
        patchedCount: number;
        discountMinor: number;
        updatedSumMinor: number | null;
        note: string;
      }> => ({
        redemptionRequestId: null,
        patchedCount: 0,
        discountMinor: 0,
        updatedSumMinor: null,
        note: 'no confirmed redemption pending a receipt',
      })),
    },
    outbox: { registerHandler: vi.fn(), enqueue: vi.fn(), kick: vi.fn() },
  };
}

function makeWebhookService(db: unknown, deps: ReturnType<typeof webhookDeps>) {
  return new MoyskladWebhookService(
    db as never,
    deps.moysklad as never,
    deps.imports as never,
    {} as never,
    deps.ledger as never,
    deps.discount as never,
    deps.redemption as never,
    deps.outbox as never,
    {} as never,
  );
}

describe('MoyskladWebhookService sale-before-member ordering', () => {
  it('sale before its counterparty syncs the member inline and accrues', async () => {
    const counterparty = {
      id: CP_UUID,
      name: 'Смирнов Алексей',
      actualMobilePhone: '+7 927 100-20-30',
      bonusProgram: { meta: { href: 'x' } },
    };
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'active' }], // store resolves
      [], // member not linked yet (by id/alias)
      [], // member not found by the counterparty phone either
      [{ id: 'm1', linked: true }], // member registered by the inline sync
      [{ id: 'a1' }], // account
    ]);
    const deps = webhookDeps(counterparty);
    const service = makeWebhookService(db, deps);

    const outcome = await service.syncSaleDoc(
      { id: 't1', slug: 'bunker' },
      'retaildemand',
      saleDoc() as never,
    );

    expect(outcome).toBe('accrued 50');
    expect(deps.moysklad.counterpartyById).toHaveBeenCalledWith(
      'bunker',
      CP_UUID,
    );
    expect(deps.imports.importOneCounterparty).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({ externalRefs: { msCounterpartyId: CP_UUID } }),
    );
    expect(deps.ledger.accrue).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `moysklad:retaildemand:${SALE_UUID}`,
      }),
    );
  });

  it('counterparty outside the bonus program keeps the sale skipped', async () => {
    const counterparty = {
      id: CP_UUID,
      name: 'Прохожий',
      actualMobilePhone: '+7 927 000-00-01',
      // no bonusProgram — not a program member
    };
    const db = fakeSelectDb([[{ id: 'store-1', status: 'active' }], [], []]);
    const deps = webhookDeps(counterparty);
    const service = makeWebhookService(db, deps);

    const outcome = await service.syncSaleDoc(
      { id: 't1', slug: 'bunker' },
      'retaildemand',
      saleDoc() as never,
    );

    expect(outcome).toBe('skipped (counterparty is not a member)');
    expect(deps.imports.importOneCounterparty).not.toHaveBeenCalled();
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });

  it('a counterparty that disappeared from MoySklad keeps the sale skipped', async () => {
    const db = fakeSelectDb([[{ id: 'store-1', status: 'active' }], [], []]);
    const deps = webhookDeps(null);
    const service = makeWebhookService(db, deps);

    const outcome = await service.syncSaleDoc(
      { id: 't1', slug: 'bunker' },
      'retaildemand',
      saleDoc() as never,
    );

    expect(outcome).toBe('skipped (counterparty is not a member)');
    expect(deps.imports.importOneCounterparty).not.toHaveBeenCalled();
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });

  it('a confirmed redemption is bound to the receipt without an accrual (ADR 0028)', async () => {
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'active' }], // store resolves
      [{ id: 'm1', linked: true }], // member already linked
      [{ id: 'a1' }], // account
    ]);
    const deps = webhookDeps(null);
    deps.redemption.applyForSaleDoc = vi.fn(async () => ({
      redemptionRequestId: 'r1',
      patchedCount: 1,
      discountMinor: 15000,
      updatedSumMinor: 15000,
      note: 'redemption discount on 1 positions',
    }));
    const service = makeWebhookService(db, deps);

    const outcome = await service.syncSaleDoc(
      { id: 't1', slug: 'bunker' },
      'retaildemand',
      saleDoc() as never,
    );

    expect(outcome).toBe('recorded without accrual (redemption receipt, ADR 0028)');
    expect(deps.redemption.applyForSaleDoc).toHaveBeenCalled();
    expect(deps.ledger.accrue).toHaveBeenCalledWith(
      expect.objectContaining({
        redemptionRequestId: 'r1',
        // the patched money is recorded on the purchase, but a redemption
        // receipt earns nothing (ADR 0028)
        amountMinor: 15000,
        skipAccrual: true,
      }),
    );
  });

  it('a sale on a closed store is a terminal skip, not a retry', async () => {
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'closed' }], // РЦ / warehouse
    ]);
    const deps = webhookDeps(null);
    const service = makeWebhookService(db, deps);

    const outcome = await service.syncSaleDoc(
      { id: 't1', slug: 'bunker' },
      'retaildemand',
      saleDoc() as never,
    );

    expect(outcome).toContain('store is closed');
    // A permanently failing row would deadlock the poller cursor: the skip
    // must not reach the ledger or schedule anything.
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
    expect(deps.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('a failing redemption patch defers the accrual for retry', async () => {
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'active' }],
      [{ id: 'm1', linked: true }],
      [{ id: 'a1' }],
    ]);
    const deps = webhookDeps(null);
    deps.redemption.applyForSaleDoc = vi.fn(async () => {
      throw new Error('MoySklad отклонил обновление позиции документа: HTTP 500');
    });
    const service = makeWebhookService(db, deps);

    await expect(
      service.syncSaleDoc(
        { id: 't1', slug: 'bunker' },
        'retaildemand',
        saleDoc() as never,
      ),
    ).rejects.toThrowError(/redemption .* requires retry/);
    expect(deps.outbox.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'moysklad.redemption_apply',
        dedupeKey: `moysklad.redemption:t1:retaildemand:${SALE_UUID}`,
      }),
    );
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });
});

describe('MoyskladWebhookService retryable outcomes', () => {
  it('store not mapped is retryable — throws instead of a silent skip', async () => {
    const db = fakeSelectDb([[]]); // no store for the document's warehouse uuid
    const deps = webhookDeps(null);
    const service = makeWebhookService(db, deps);

    await expect(
      service.syncSaleDoc(
        { id: 't1', slug: 'bunker' },
        'retaildemand',
        saleDoc() as never,
      ),
    ).rejects.toThrowError(/not mapped/);
    expect(deps.moysklad.counterpartyById).not.toHaveBeenCalled();
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });

  it('member without an account is retryable — throws instead of a silent skip', async () => {
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'active' }],
      [{ id: 'm1' }], // member resolved
      [], // …but has no account yet (unfinished backfill / drift)
    ]);
    const deps = webhookDeps(null);
    const service = makeWebhookService(db, deps);

    await expect(
      service.syncSaleDoc(
        { id: 't1', slug: 'bunker' },
        'retaildemand',
        saleDoc() as never,
      ),
    ).rejects.toThrowError(/no account/);
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });

  it('a bonus-program counterparty that still resolves to no member is retryable, not terminal', async () => {
    const counterparty = {
      id: CP_UUID,
      name: 'Смирнов Алексей',
      actualMobilePhone: '+7 927 100-20-30',
      bonusProgram: { meta: { href: 'x' } },
    };
    const db = fakeSelectDb([
      [{ id: 'store-1', status: 'active' }],
      [], // member not linked
      [], // still not linked after the inline sync (link race / duplicate)
    ]);
    // Intake matched an existing member by phone but the link did not land.
    const deps = webhookDeps(counterparty, {
      outcome: 'skipped',
      memberId: 'm-other',
    });
    const service = makeWebhookService(db, deps);

    await expect(
      service.syncSaleDoc(
        { id: 't1', slug: 'bunker' },
        'retaildemand',
        saleDoc() as never,
      ),
    ).rejects.toThrowError(/bonus program/);
    expect(deps.imports.importOneCounterparty).toHaveBeenCalled();
    expect(deps.ledger.accrue).not.toHaveBeenCalled();
  });

  it('the webhook report counts a retryable failure as an error, not a skip', async () => {
    const db = fakeSelectDb([[]]); // store not mapped
    const deps = webhookDeps(null);
    const service = makeWebhookService(db, deps);

    const report = await service.handle({ id: 't1', slug: 'bunker' }, [
      { entity: 'retaildemand', id: SALE_UUID, action: 'CREATE' },
    ]);

    expect(report).toMatchObject({
      received: 1,
      processed: 0,
      skipped: 0,
      errors: 1,
    });
  });
});

describe('MoyskladPollerService manual tenant scope', () => {
  it('polls only the requested tenant', async () => {
    const settings = new Map<string, unknown>();
    const moysklad = fakeMoyskladLists({ counterparty: [], retaildemand: [], demand: [] });
    const poller = new MoyskladPollerService(
      fakePollerDb(settings, [
        { id: 't1', slug: 'prohook' },
        { id: 't2', slug: 'bunker' },
      ]) as never,
      moysklad as never,
      webhookStub() as never,
    );

    const report = await poller.pollOnce('t1');

    expect(report.tenants.map((tenant) => tenant.slug)).toEqual(['prohook']);
  });
});

describe('MoyskladWebhookService counterparty intake outcomes', () => {
  const counterpartyRow = {
    id: CP_UUID,
    name: 'Смирнов Алексей',
    actualMobilePhone: '+7 927 100-20-30',
    bonusProgram: { meta: { href: 'x' } },
  };

  it('a conflict (different link owner) throws — visible and retried, never a clean skip', async () => {
    const deps = webhookDeps(null, {
      outcome: 'conflict',
      memberId: 'm-other',
    });
    const service = makeWebhookService(fakeSelectDb([]), deps);

    await expect(
      service.syncCounterpartyRow(
        { id: 't1', slug: 'bunker' },
        counterpartyRow as never,
      ),
    ).rejects.toThrowError(/conflict/);
  });

  it('an existing same-owner member stays a clean skip', async () => {
    const deps = webhookDeps(null, { outcome: 'skipped', memberId: 'm1' });
    const service = makeWebhookService(fakeSelectDb([]), deps);

    const outcome = await service.syncCounterpartyRow(
      { id: 't1', slug: 'bunker' },
      counterpartyRow as never,
    );

    expect(outcome).toBe('skipped (exists)');
  });

  it('a fresh counterparty registers the member', async () => {
    const deps = webhookDeps(null, { outcome: 'imported', memberId: 'm1' });
    const service = makeWebhookService(fakeSelectDb([]), deps);

    const outcome = await service.syncCounterpartyRow(
      { id: 't1', slug: 'bunker' },
      counterpartyRow as never,
    );

    expect(outcome).toBe('member m1 registered');
  });
});
