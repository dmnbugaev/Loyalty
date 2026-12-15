import {
  BadRequestException,
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
  Res,
  StreamableFile,
} from "@nestjs/common";
import type { Response } from "express";
// exceljs is CommonJS; a named import does not survive pure Node ESM.
import exceljs from "exceljs";
const { Workbook } = exceljs;
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { listTenantFilter } from "../common/tenant-scope.js";
import {
  OPERATIONS_ACTIONS,
  OperationsLogService,
  type OperationsLogAction,
} from "./operations-log.service.js";

const ACTION_LABELS: Record<string, string> = {
  accrual: "Начисление баллов",
  redemption: "Списание баллов",
  refund: "Возврат баллов",
  adjustment: "Корректировка",
  expire: "Истечение срока",
  import_opening: "Перенос баллов",
  member_created: "Создание клиента",
};

const SOURCE_LABELS: Record<string, string> = {
  cashier_panel: "РМК",
  admin_panel: "панель",
  system: "система",
  import: "импорт",
  miniapp: "мини-приложение",
  website: "сайт",
};

function parseDate(value: string | undefined, label: string): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${label} must be a valid ISO date`);
  }
  return date;
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const MAX_EXPORT_ROWS = 100_000;

/** Teyca «Операции»: client loyalty events with filters and XLSX export. */
@Controller("admin/operations")
export class OperationsLogController {
  constructor(private readonly operations: OperationsLogService) {}

  @Get()
  @Roles(...FULL_ACCESS_ROLES)
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId: string | undefined,
    @Query("from") from: string | undefined,
    @Query("to") to: string | undefined,
    @Query("storeId") storeId: string | undefined,
    @Query("action") action: string | undefined,
    @Query("q") q: string | undefined,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query("limit", new DefaultValuePipe(50), ParseIntPipe) limit = 50,
  ) {
    if (action && !OPERATIONS_ACTIONS.includes(action as OperationsLogAction)) {
      throw new BadRequestException("Unknown action filter");
    }
    return this.operations.list({
      tenantId: listTenantFilter(actor, tenantId),
      from: parseDate(from, "from"),
      to: parseDate(to, "to"),
      storeId,
      action,
      q,
      page: Math.max(1, page),
      limit: Math.min(200, Math.max(1, limit)),
    });
  }

  /** The log as XLSX — Teyca's «Действия» Excel button. */
  @Get("export")
  @Roles(...FULL_ACCESS_ROLES)
  async export(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId: string | undefined,
    @Query("from") from: string | undefined,
    @Query("to") to: string | undefined,
    @Query("storeId") storeId: string | undefined,
    @Query("action") action: string | undefined,
    @Query("q") q: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    if (action && !OPERATIONS_ACTIONS.includes(action as OperationsLogAction)) {
      throw new BadRequestException("Unknown action filter");
    }
    const { items } = await this.operations.list({
      tenantId: listTenantFilter(actor, tenantId),
      from: parseDate(from, "from"),
      to: parseDate(to, "to"),
      storeId,
      action,
      q,
      page: 1,
      limit: MAX_EXPORT_ROWS,
    });

    const workbook = new Workbook();
    const sheet = workbook.addWorksheet("Операции");
    sheet.columns = [
      { header: "Дата", key: "createdAt", width: 20 },
      { header: "ID покупателя", key: "memberId", width: 38 },
      { header: "№ карты", key: "cardNumber", width: 10 },
      { header: "Телефон", key: "phone", width: 16 },
      { header: "Действие", key: "action", width: 22 },
      { header: "Баллы", key: "points", width: 10 },
      { header: "Сумма чека, ₽", key: "amountRub", width: 16 },
      { header: "Канал", key: "source", width: 16 },
      { header: "Магазин", key: "storeName", width: 24 },
    ];
    for (const row of items) {
      sheet.addRow({
        createdAt: row.createdAt.slice(0, 19).replace("T", " "),
        memberId: row.memberId,
        cardNumber: row.cardNumber ?? "",
        phone: row.phone,
        action: ACTION_LABELS[row.action] ?? row.action,
        points: row.points ?? "",
        amountRub: row.amountMinor !== null ? row.amountMinor / 100 : "",
        source: row.source ? (SOURCE_LABELS[row.source] ?? row.source) : "",
        storeName: row.storeName ?? "",
      });
    }
    res.set({
      "Content-Type": XLSX_TYPE,
      "Content-Disposition": `attachment; filename="loya-operations-log-${new Date().toISOString().slice(0, 10)}.xlsx"`,
    });
    return new StreamableFile(Buffer.from(await workbook.xlsx.writeBuffer()));
  }
}
