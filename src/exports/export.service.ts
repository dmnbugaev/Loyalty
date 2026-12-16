import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
// exceljs is CommonJS; a named import does not survive pure Node ESM.
import exceljs from "exceljs";
const { Workbook } = exceljs;
import { DB, type Db } from "../database/database.module.js";
import {
  accounts,
  ledgerEntries,
  members,
  purchases,
  stores,
} from "../database/schema.js";

const ENTRY_TYPE_LABELS: Record<string, string> = {
  accrual: "начисление",
  redemption: "списание",
  refund: "возврат",
  adjustment: "корректировка",
  expire: "сгорание",
  import_opening: "перенос баланса",
};

const SOURCE_LABELS: Record<string, string> = {
  cashier_panel: "касса",
  admin_panel: "админка",
  system: "система",
  import: "импорт",
  miniapp: "мини-приложение",
  website: "сайт",
};

/** Safety cap: an export is a report, not a data pipeline. */
const MAX_OPERATION_ROWS = 100_000;

function xlsxDate(value: Date): string {
  return value.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * «Экспорт данных» (Teyca parity, stage H): clients and operations as XLSX.
 * The Teyca export is the migration format; Loya's export mirrors its role —
 * an offline copy of the client base and the operation log.
 */
@Injectable()
export class ExportService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async membersWorkbook(tenantId: string): Promise<Buffer> {
    const [rows, spendRows] = await Promise.all([
      this.db
        .select({
          id: members.id,
          phone: members.phone,
          cardNumber: members.cardNumber,
          lastName: members.lastName,
          firstName: members.firstName,
          middleName: members.middleName,
          balancePoints: accounts.balancePoints,
          status: members.status,
          source: members.source,
          createdAt: members.createdAt,
        })
        .from(members)
        .innerJoin(accounts, eq(accounts.memberId, members.id))
        .where(eq(members.tenantId, tenantId))
        .orderBy(desc(members.createdAt)),
      this.db
        .select({
          memberId: purchases.memberId,
          count: sql<number>`count(*)::int`,
          total: sql<string>`coalesce(sum(${purchases.amountMinor}), 0)::bigint`,
        })
        .from(purchases)
        .where(eq(purchases.tenantId, tenantId))
        .groupBy(purchases.memberId),
    ]);
    const spendByMember = new Map(
      spendRows.map((r) => [r.memberId, { count: r.count, total: Number(r.total) }]),
    );

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("Покупатели");
    sheet.columns = [
      { header: "Телефон", key: "phone", width: 16 },
      { header: "№ карты", key: "cardNumber", width: 10 },
      { header: "Фамилия", key: "lastName", width: 24 },
      { header: "Имя", key: "firstName", width: 20 },
      { header: "Отчество", key: "middleName", width: 24 },
      { header: "Баллы", key: "balancePoints", width: 10 },
      { header: "Сумма покупок, ₽", key: "totalSpendRub", width: 18 },
      { header: "Средний чек, ₽", key: "avgCheckRub", width: 16 },
      { header: "Статус", key: "status", width: 14 },
      { header: "Источник", key: "source", width: 18 },
      { header: "Создан", key: "createdAt", width: 20 },
    ];
    for (const row of rows) {
      const spend = spendByMember.get(row.id);
      const totalSpendMinor = spend?.total ?? 0;
      const purchasesCount = spend?.count ?? 0;
      sheet.addRow({
        phone: row.phone ?? "",
        cardNumber: row.cardNumber ?? "",
        lastName: row.lastName ?? "",
        firstName: row.firstName ?? "",
        middleName: row.middleName ?? "",
        balancePoints: row.balancePoints,
        totalSpendRub: totalSpendMinor / 100,
        avgCheckRub:
          purchasesCount > 0 ? Math.round(totalSpendMinor / purchasesCount) / 100 : "",
        status: row.status === "active" ? "активен" : "заблокирован",
        source: row.source,
        createdAt: xlsxDate(row.createdAt),
      });
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  async operationsWorkbook(input: {
    tenantId: string;
    memberId?: string;
    from?: Date;
    to?: Date;
  }): Promise<Buffer> {
    const conditions = [eq(ledgerEntries.tenantId, input.tenantId)];
    if (input.memberId) {
      const [member] = await this.db
        .select({ id: members.id })
        .from(members)
        .where(
          and(eq(members.id, input.memberId), eq(members.tenantId, input.tenantId)),
        )
        .limit(1);
      if (!member) throw new NotFoundException("Member not found in this network");
      const [account] = await this.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.memberId, member.id))
        .limit(1);
      if (account) conditions.push(eq(ledgerEntries.accountId, account.id));
    }
    if (input.from) conditions.push(gte(ledgerEntries.createdAt, input.from));
    if (input.to) conditions.push(lte(ledgerEntries.createdAt, input.to));

    const rows = await this.db
      .select({
        createdAt: ledgerEntries.createdAt,
        entryType: ledgerEntries.entryType,
        points: ledgerEntries.points,
        balanceAfter: ledgerEntries.balanceAfter,
        reason: ledgerEntries.reason,
        source: ledgerEntries.source,
        storeName: stores.name,
        storeCity: stores.city,
        receipt: purchases.externalRef,
        purchaseAmountMinor: purchases.amountMinor,
      })
      .from(ledgerEntries)
      .leftJoin(stores, eq(stores.id, ledgerEntries.storeId))
      .leftJoin(purchases, eq(purchases.id, ledgerEntries.purchaseId))
      .where(and(...conditions))
      .orderBy(asc(ledgerEntries.createdAt))
      .limit(MAX_OPERATION_ROWS);

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("Операции");
    sheet.columns = [
      { header: "Дата", key: "createdAt", width: 20 },
      { header: "Тип", key: "entryType", width: 16 },
      { header: "Баллы", key: "points", width: 10 },
      { header: "Баланс после", key: "balanceAfter", width: 13 },
      { header: "Магазин", key: "storeName", width: 24 },
      { header: "Город", key: "storeCity", width: 16 },
      { header: "Чек", key: "receipt", width: 18 },
      { header: "Сумма покупки, ₽", key: "amountRub", width: 18 },
      { header: "Причина", key: "reason", width: 32 },
      { header: "Источник", key: "source", width: 16 },
    ];
    for (const row of rows) {
      sheet.addRow({
        createdAt: xlsxDate(row.createdAt),
        entryType: ENTRY_TYPE_LABELS[row.entryType] ?? row.entryType,
        points: row.points,
        balanceAfter: row.balanceAfter,
        storeName: row.storeName ?? "",
        storeCity: row.storeCity ?? "",
        receipt: row.receipt ?? "",
        amountRub:
          row.purchaseAmountMinor !== null
            ? Number(row.purchaseAmountMinor) / 100
            : "",
        reason: row.reason ?? "",
        source: SOURCE_LABELS[row.source] ?? row.source,
      });
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }
}
