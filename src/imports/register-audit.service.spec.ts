import { describe, expect, it, vi } from 'vitest';
import {
  formatRegisterAuditDigest,
  RegisterAuditService,
  type RegisterAuditReport,
} from './register-audit.service.js';

/* ---------------------------------------------------------------- */
/* Minimal Drizzle-shaped fakes (no database).                       */
/* ---------------------------------------------------------------- */

type Row = Record<string, unknown>;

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

function fakeDb() {
  const inserted: Row[] = [];
  return {
    inserted,
    select() {
      return selectReturning([]);
    },
    insert() {
      const promise = Promise.resolve() as Promise<void> & {
        values(v: Row): unknown;
      };
      promise.values = (v: Row) => {
        inserted.push(v);
        return promise;
      };
      return promise;
    },
  };
}

/** listEntity fake keyed by entity name; yields the configured rows. */
function fakeMsClient(byEntity: Record<string, Row[]>) {
  return {
    listEntity: vi.fn(async function* <T>(
      _slug: string,
      entity: string,
    ): AsyncGenerator<T> {
      for (const row of byEntity[entity] ?? []) yield row as T;
    }),
  };
}

const STORE_HREF = (id: string) => ({ meta: { href: `https://x/entity/retailstore/${id}` } });
const SHIFT_HREF = (id: string) => ({ meta: { href: `https://x/entity/retailshift/${id}` } });

function digestReport(partial: Partial<RegisterAuditReport>): RegisterAuditReport {
  return {
    windowFrom: '2026-12-28 00:00:00',
    windowTo: '2026-12-30 18:00:00',
    stores: [],
    totals: { residualMinor: 0, proceedsCashMinor: 0, receipts: 0, attentionStores: 0 },
    ...partial,
  };
}

describe('formatRegisterAuditDigest', () => {
  it('lists attention stores with residuals and no-cashout days, sorted by residual', () => {
    const text = formatRegisterAuditDigest({
      bunker: digestReport({
        stores: [
          {
            storeId: 's1', storeName: 'Магазин Техническая', shifts: 3, openShifts: 0, closedShifts: 3,
            proceedsCashMinor: 2_337_500, cashoutMinor: 0, cashinMinor: 0, residualMinor: 2_337_500,
            receipts: 98, returns: 0, cashReturnMinor: 0, daysWithCashNoCashout: ['2026-12-28', '2026-12-29'],
            violations: ['ОСТАТОК В ЯЩИКЕ 23375.00 ₽ за 3 дня — изъятия не записаны?'],
          },
          {
            storeId: 's2', storeName: 'Магазин Чапаева', shifts: 3, openShifts: 0, closedShifts: 3,
            proceedsCashMinor: 867_100, cashoutMinor: 0, cashinMinor: 110_000, residualMinor: 977_100,
            receipts: 39, returns: 0, cashReturnMinor: 0, daysWithCashNoCashout: [],
            violations: [],
          },
        ],
        totals: { residualMinor: 3_314_600, proceedsCashMinor: 3_204_600, receipts: 137, attentionStores: 1 },
      }),
    });
    expect(text).toContain('Кассы ProHook/Бункер — 2026-12-30');
    expect(text).toContain('Бункер: 1 из 2 точек — остаток всего 33146.00 ₽');
    expect(text).toContain('• Магазин Техническая — 23375.00 ₽ (2 дн. без изъятий)');
    // Clean stores never appear in the digest lines.
    expect(text).not.toContain('Чапаева');
  });

  it('reports a clean network and returns null for no results', () => {
    const text = formatRegisterAuditDigest({
      prohook: digestReport({
        stores: [
          {
            storeId: 's1', storeName: 'Точка', shifts: 1, openShifts: 0, closedShifts: 1,
            proceedsCashMinor: 100, cashoutMinor: 100, cashinMinor: 0, residualMinor: 0,
            receipts: 1, returns: 0, cashReturnMinor: 0, daysWithCashNoCashout: [], violations: [],
          },
        ],
        totals: { residualMinor: 0, proceedsCashMinor: 100, receipts: 1, attentionStores: 0 },
      }),
    });
    expect(text).toContain('ProHook: ✅ замечаний нет');
    expect(formatRegisterAuditDigest({})).toBeNull();
  });
});

function makeService(byEntity: Record<string, Row[]>) {
  const db = fakeDb();
  const service = new RegisterAuditService(
    db as never,
    fakeMsClient(byEntity) as never,
  );
  return { service, db };
}

describe('RegisterAuditService.runForTenant', () => {
  it('computes the drawer residual and flags an unrecorded-cashout store', async () => {
    const { service, db } = makeService({
      retailstore: [{ id: 'st1', name: 'Тархова 39' }],
      retailshift: [
        {
          id: 'sh1',
          name: 'Смена №1',
          moment: '2026-12-28 08:00:00.000',
          closeDate: '2026-12-28 22:00:00.000',
          proceedsCash: 5_000_000, // 50 000 ₽
          retailStore: STORE_HREF('st1'),
        },
        {
          id: 'sh2',
          name: 'Смена №2',
          moment: '2026-12-29 08:00:00.000',
          closeDate: '2026-12-29 22:00:00.000',
          proceedsCash: 3_000_000, // 30 000 ₽
          retailStore: STORE_HREF('st1'),
        },
      ],
      retaildrawercashout: [
        {
          id: 'co1',
          moment: '2026-12-28 22:05:00.000',
          sum: 1_000_000, // 10 000 ₽
          retailShift: SHIFT_HREF('sh1'),
        },
      ],
      retaildrawercashin: [],
      retaildemand: [
        {
          id: 'r1',
          name: '00001',
          moment: '2026-12-28 12:00:00.000',
          updated: '2026-12-28 12:00:10.000',
          sum: 150_000,
          cashSum: 150_000,
          noCashSum: 0,
          retailStore: STORE_HREF('st1'),
        },
      ],
      retailsalesreturn: [],
    });

    const report = await service.runForTenant('t1', 'prohook');

    const store = report.stores.find((s) => s.storeId === 'st1');
    expect(store).toBeDefined();
    expect(store!.shifts).toBe(2);
    expect(store!.closedShifts).toBe(2);
    expect(store!.proceedsCashMinor).toBe(8_000_000);
    expect(store!.cashoutMinor).toBe(1_000_000);
    expect(store!.residualMinor).toBe(7_000_000);
    // 70 000 ₽ residual passes the 10 000 ₽ threshold → attention. The one
    // cashout covers its day, so the "no cashouts at all" complaint is absent.
    expect(store!.violations.join('\n')).toContain('ОСТАТОК В ЯЩИКЕ');
    expect(store!.violations.join('\n')).not.toContain('НЕТ ИЗЪЯТИЙ');
    expect(report.totals.attentionStores).toBe(1);
    // The check row is stored with ok=false.
    expect(db.inserted).toHaveLength(1);
    expect(db.inserted[0]!.ok).toBe(false);
  });

  it('does not flag a store whose cashouts cover the takings', async () => {
    const { service, db } = makeService({
      retailstore: [{ id: 'st1', name: 'Точка' }],
      retailshift: [
        {
          id: 'sh1',
          moment: '2026-12-29 08:00:00.000',
          closeDate: '2026-12-29 22:00:00.000',
          proceedsCash: 800_000, // 8 000 ₽ — below the residual threshold
          retailStore: STORE_HREF('st1'),
        },
      ],
      retaildrawercashout: [
        {
          id: 'co1',
          moment: '2026-12-29 22:10:00.000',
          sum: 800_000,
          retailShift: SHIFT_HREF('sh1'),
        },
      ],
      retaildrawercashin: [],
      retaildemand: [
        {
          id: 'r1',
          name: '00002',
          moment: '2026-12-29 12:00:00.000',
          updated: '2026-12-29 12:00:20.000',
          sum: 800_000,
          cashSum: 800_000,
          noCashSum: 0,
          retailStore: STORE_HREF('st1'),
        },
      ],
      retailsalesreturn: [],
    });

    const report = await service.runForTenant('t1', 'prohook');
    const store = report.stores.find((s) => s.storeId === 'st1')!;
    expect(store.residualMinor).toBe(0);
    // The single day had cash revenue and a recorded cashout — no complaint.
    expect(store.daysWithCashNoCashout).toEqual([]);
    expect(store.violations).toEqual([]);
    expect(report.totals.attentionStores).toBe(0);
    expect(db.inserted[0]!.ok).toBe(true);
  });

  it('flags receipt invariants: empty receipt, overpayment, duplicate number, late edit, stale open shift', async () => {
    const { service } = makeService({
      retailstore: [{ id: 'st1', name: 'Точка' }],
      retailshift: [
        {
          id: 'sh-open',
          moment: '2026-12-27 08:00:00.000', // far older than 20 h, no close
          retailStore: STORE_HREF('st1'),
        },
      ],
      retaildrawercashout: [],
      retaildrawercashin: [],
      retaildemand: [
        {
          id: 'r1',
          name: '00010',
          moment: '2026-12-28 12:00:00.000',
          updated: '2026-12-28 12:40:00.000', // +40 min → late edit
          sum: 0, // empty receipt
          cashSum: 0,
          noCashSum: 0,
          retailStore: STORE_HREF('st1'),
        },
        {
          id: 'r2',
          name: '00010', // duplicate number the same store+day
          moment: '2026-12-28 13:00:00.000',
          updated: '2026-12-28 13:00:05.000',
          sum: 100_000,
          cashSum: 150_000, // paid > sum
          noCashSum: 0,
          retailStore: STORE_HREF('st1'),
        },
      ],
      retailsalesreturn: [],
    });

    const report = await service.runForTenant('t1', 'bunker');
    const violations = report.stores[0]!.violations.join('\n');
    expect(violations).toContain('ПУСТОЙ ЧЕК');
    expect(violations).toContain('ОПЛАТА БОЛЬШЕ СУММЫ');
    expect(violations).toContain('ДУБЛЬ НОМЕРА');
    expect(violations).toContain('ПРАВКА');
    expect(violations).toContain('ОТКРЫТАЯ СМЕНА');
    // Cash revenue exists, zero cashouts recorded → the complaint fires.
    expect(violations).toContain('НЕТ ИЗЪЯТИЙ');
  });

  it('resolves the store of a drawer operation through its retail shift', async () => {
    const { service } = makeService({
      retailstore: [{ id: 'st1', name: 'Точка' }],
      retailshift: [
        {
          id: 'sh1',
          moment: '2026-12-29 08:00:00.000',
          closeDate: '2026-12-29 22:00:00.000',
          proceedsCash: 900_000,
          retailStore: STORE_HREF('st1'),
        },
        {
          id: 'sh-old', // shift outside the window is not in the map
          moment: '2026-11-01 08:00:00.000',
          closeDate: '2026-11-01 22:00:00.000',
          proceedsCash: 100,
          retailStore: STORE_HREF('st1'),
        },
      ],
      retaildrawercashout: [
        {
          id: 'co1',
          moment: '2026-12-29 22:30:00.000',
          sum: 900_000,
          retailShift: SHIFT_HREF('sh1'),
        },
        {
          // Bound to a shift from outside the window → skipped, no phantom store.
          id: 'co2',
          moment: '2026-12-29 23:00:00.000',
          sum: 50_000,
          retailShift: SHIFT_HREF('sh-old'),
        },
      ],
      retaildrawercashin: [],
      retaildemand: [
        {
          id: 'r1',
          name: '00003',
          moment: '2026-12-29 12:00:00.000',
          updated: '2026-12-29 12:00:05.000',
          sum: 900_000,
          cashSum: 900_000,
          noCashSum: 0,
          retailStore: STORE_HREF('st1'),
        },
      ],
      retailsalesreturn: [],
    });

    const report = await service.runForTenant('t1', 'prohook');
    // Both shifts are listed by MS for the window only via the moment filter
    // in production; the fake feeds them all — the map holds both, so the
    // store count stays 1 and the sh1 cashout marks the day.
    expect(report.stores).toHaveLength(1);
    const store = report.stores[0]!;
    expect(store.daysWithCashNoCashout).toEqual([]);
  });
});
