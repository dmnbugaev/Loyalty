import { UnprocessableEntityException } from "@nestjs/common";
// exceljs is CommonJS; a named import does not survive pure Node ESM.
import exceljs from "exceljs";
import type { ImportRow } from "./import.types.js";

const { Workbook } = exceljs;

/**
 * Teyca exports an Excel client list whose exact columns are not documented;
 * headers are matched by substring so both Russian and English exports work.
 * Only trusted admins upload files here.
 */
function matchColumn(headers: string[], keys: string[]): number {
  for (const key of keys) {
    const index = headers.findIndex((h) => h.toLowerCase().includes(key));
    if (index >= 0) return index;
  }
  return -1;
}

/** exceljs cells may hold primitives, { text }, { result } or rich text. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const record = value as { text?: unknown; result?: unknown; richText?: { text?: string }[] };
    if (typeof record.text === "string") return record.text;
    if (record.richText !== undefined) {
      return record.richText.map((part) => part.text ?? "").join("");
    }
    if (record.result !== undefined) return cellText(record.result);
  }
  return "";
}

function parseBalance(value: unknown): number {
  const text = cellText(value).replace(/\s/g, "").replace(",", ".");
  if (text === "") return 0;
  const parsed = Number.parseFloat(text);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.trunc(parsed));
}

export async function parseTeycaXlsx(buffer: Buffer): Promise<ImportRow[]> {
  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new UnprocessableEntityException("Не удалось прочитать XLSX-файл");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2) {
    throw new UnprocessableEntityException("Файл не содержит строк с данными");
  }

  const headerRow = sheet.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    headers[colNumber - 1] = cellText(cell.value);
  });

  const phoneCol = matchColumn(headers, ["телефон", "phone", "номер"]);
  if (phoneCol < 0) {
    throw new UnprocessableEntityException(
      "В файле не найдена колонка с телефоном — проверьте, что это выгрузка клиентов Тейки",
    );
  }
  const balanceCol = matchColumn(headers, ["балл", "бонус", "balance", "остаток"]);
  const lastCol = matchColumn(headers, ["фамилия", "lastname", "фамили"]);
  const firstCol = matchColumn(headers, ["имя", "firstname", "имени"]);
  const middleCol = matchColumn(headers, ["отчество"]);
  const idCol = matchColumn(headers, ["user_id", "userid", "id карт", "карта", "card"]);

  const rows: ImportRow[] = [];
  for (let i = 2; i <= sheet.rowCount; i += 1) {
    const row = sheet.getRow(i);
    const read = (col: number): unknown =>
      col >= 0 ? (row.getCell(col + 1).value ?? null) : null;
    const raw: Record<string, unknown> = {};
    headers.forEach((h, idx) => {
      if (h) raw[h] = read(idx);
    });
    const phoneValue = cellText(read(phoneCol)).trim();
    if (phoneValue === "") continue;

    // Excel stores phone numbers as numbers — restore integer text.
    const phone = phoneValue.replace(/\.0$/, "");
    rows.push({
      phone,
      balance: parseBalance(read(balanceCol)),
      lastName: cellText(read(lastCol)).trim() || null,
      firstName: cellText(read(firstCol)).trim() || null,
      middleName: cellText(read(middleCol)).trim() || null,
      externalRefs: (() => {
        const id = cellText(read(idCol)).trim();
        return id ? { teycaUserId: id } : undefined;
      })(),
      raw,
    });
  }
  return rows;
}
