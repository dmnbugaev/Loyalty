import { describe, expect, it } from "vitest";
import { UnprocessableEntityException } from "@nestjs/common";
import { Workbook } from "exceljs";
import { parseTeycaXlsx } from "./teyca.parser.js";

interface RowInput {
  phone: unknown;
  bonus?: unknown;
  last?: unknown;
  first?: unknown;
  uid?: unknown;
}

/** Builds a Teyca-like clients export in memory (same shape as the e2e helper). */
async function buildXlsx(
  rows: RowInput[],
  columns: { header: string; key: string }[] = [
    { header: "Телефон", key: "phone" },
    { header: "Фамилия", key: "last" },
    { header: "Имя", key: "first" },
    { header: "Баллы", key: "bonus" },
    { header: "user_id", key: "uid" },
  ],
): Promise<Buffer> {
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Клиенты");
  sheet.columns = columns;
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

describe("parseTeycaXlsx", () => {
  it("parses numeric and string balances", async () => {
    const xlsx = await buildXlsx([
      { phone: "+7 900 111-22-33", bonus: "150", uid: "t-1" },
      { phone: "89005556677", bonus: 40 },
    ]);
    const rows = await parseTeycaXlsx(xlsx);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ balance: 150 });
    expect(rows[1]).toMatchObject({ balance: 40 });
    expect(rows.every((r) => r.parseError === undefined)).toBe(true);
  });

  it("rejects the whole file when the balance column is missing", async () => {
    const xlsx = await buildXlsx(
      [{ phone: "79001112233" }],
      [
        { header: "Телефон", key: "phone" },
        { header: "Имя", key: "first" },
      ],
    );
    const error = await parseTeycaXlsx(xlsx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(String((error as Error).message)).toContain("баланс");
  });

  it("flags a non-numeric balance instead of silently zeroing it", async () => {
    const xlsx = await buildXlsx([
      { phone: "79001112233", bonus: "нет данных" },
      { phone: "79005556677", bonus: 25 },
    ]);
    const rows = await parseTeycaXlsx(xlsx);
    expect(rows).toHaveLength(2);
    expect(rows[0].parseError).toBeTruthy();
    expect(String(rows[0].parseError)).toContain("баланс");
    // The valid sibling row is unaffected.
    expect(rows[1]).toMatchObject({ balance: 25, parseError: undefined });
  });

  it("flags an empty balance cell instead of treating it as zero", async () => {
    const xlsx = await buildXlsx([{ phone: "79001112233" }]);
    const rows = await parseTeycaXlsx(xlsx);
    expect(rows).toHaveLength(1);
    expect(rows[0].parseError).toBeTruthy();
  });

  it("flags negative and fractional balances (no silent truncation)", async () => {
    const xlsx = await buildXlsx([
      { phone: "79001112233", bonus: -10 },
      { phone: "79005556677", bonus: "12.7" },
    ]);
    const rows = await parseTeycaXlsx(xlsx);
    expect(rows[0].parseError).toBeTruthy();
    expect(rows[1].parseError).toBeTruthy();
  });

  it("keeps duplicate rows for the same phone (aggregation happens before import)", async () => {
    const xlsx = await buildXlsx([
      { phone: "+7 900 111-22-33", bonus: 100, uid: "card-1" },
      { phone: "89001112233", bonus: 50, uid: "card-2" },
    ]);
    const rows = await parseTeycaXlsx(xlsx);
    expect(rows).toHaveLength(2);
    expect(rows[0].externalRefs?.teycaUserId).toBe("card-1");
    expect(rows[1].externalRefs?.teycaUserId).toBe("card-2");
  });
});
