import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import type { Response as SuperAgentResponse } from "superagent";
// exceljs is CommonJS; a named import does not survive pure Node ESM.
import exceljs from "exceljs";
const { Workbook } = exceljs;
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { MembersService } from "../src/members/members.service.js";
import { TenantsService } from "../src/tenants/tenants.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Raw binary response parser — supertest's default parser mangles XLSX. */
function binaryParser(
  res: SuperAgentResponse,
  callback: (err: Error | null, body?: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("end", () => callback(null, Buffer.concat(chunks)));
}

async function login(app: INestApplication<App>, loginName: string): Promise<string> {
  const response = await request(app.getHttpServer())
    .post("/v1/auth/login")
    .send({ login: loginName, password: PASSWORD });
  if (response.status !== 200) throw new Error(`login ${loginName}: ${response.status}`);
  return response.body.accessToken as string;
}

function cellText(cell: unknown): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "string") return cell;
  if (typeof cell === "number" || typeof cell === "boolean") return String(cell);
  if (typeof cell === "object") {
    const record = cell as { text?: unknown; result?: unknown; richText?: unknown };
    if (Array.isArray(record.richText)) {
      return record.richText.map((part) => cellText((part as { text?: unknown }).text)).join("");
    }
    if (record.text !== undefined) return cellText(record.text);
    if (record.result !== undefined) return cellText(record.result);
  }
  return "";
}

async function parseXlsx(buffer: Uint8Array): Promise<string[][]> {
  const workbook = new Workbook();
  await workbook.xlsx.load(Buffer.from(buffer) as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  const sheet = workbook.worksheets[0];
  const rows: string[][] = [];
  sheet?.eachRow((row) => {
    rows.push((row.values as unknown[]).slice(1).map(cellText));
  });
  return rows;
}

describe("Excel export «Экспорт данных» (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;
  let members: MembersService;
  let tenants: TenantsService;
  let tenantId: string;
  let adminToken: string;
  let cashierToken: string;
  let memberId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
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

    tenantId = (await tenants.create({ slug: "prohook", name: "ProHook" })).id;
    await employees.create({
      login: "ph-admin",
      password: PASSWORD,
      fullName: "Admin",
      role: "tenant_admin",
      tenantId,
    });
    const cashier = await employees.create({
      login: "ph-cashier",
      password: PASSWORD,
      fullName: "Cashier",
      role: "cashier",
      tenantId,
    });
    adminToken = await login(app, "ph-admin");
    cashierToken = await login(app, "ph-cashier");

    const storeId = (
      await request(app.getHttpServer())
        .post("/v1/stores")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ name: "Садовая", address: "ул. Садовая, 4", city: "Саратов" })
        .expect(201)
    ).body.id as string;
    await employees.setStoreAccess(cashier.id, [storeId]);

    const rule = await request(app.getHttpServer())
      .post("/v1/loyalty-rules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Base 5%",
        ruleType: "accrual_percent",
        parameters: { percent: 5, rounding: "floor" },
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/loyalty-rules/${rule.body.id}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "active" })
      .expect(200);

    memberId = (
      await members.create(
        { phone: "79001112233", lastName: "Иванов", firstName: "Иван" },
        tenantId,
        "import_teyca",
      )
    ).member.id;

    await request(app.getHttpServer())
      .post("/v1/ops/accruals")
      .set("Authorization", `Bearer ${cashierToken}`)
      .send({ memberId, storeId, amountMinor: 100_000, externalRef: "ЭКС-001" })
      .expect(201);
  });

  it("exports the client base as a valid XLSX with balances", async () => {
    const response = await request(app.getHttpServer())
      .get("/v1/admin/export/members")
      .set("Authorization", `Bearer ${adminToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);
    expect(response.headers["content-type"]).toBe(XLSX_TYPE);
    expect(response.headers["content-disposition"]).toMatch(
      /^attachment; filename="loya-members-\d{4}-\d{2}-\d{2}\.xlsx"$/,
    );

    const rows = await parseXlsx(response.body as Buffer);
    expect(rows[0]).toEqual([
      "Телефон",
      "№ карты",
      "Фамилия",
      "Имя",
      "Отчество",
      "Баллы",
      "Сумма покупок, ₽",
      "Средний чек, ₽",
      "Статус",
      "Источник",
      "Создан",
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[1][0]).toBe("79001112233");
    expect(rows[1][1]).toBe("1000001");
    expect(rows[1][2]).toBe("Иванов");
    expect(rows[1][5]).toBe("50");
    expect(rows[1][6]).toBe("1000");
    expect(rows[1][7]).toBe("1000");
    expect(rows[1][8]).toBe("активен");
  });

  it("exports operations, scoped by member and period", async () => {
    const response = await request(app.getHttpServer())
      .get(
        `/v1/admin/export/operations?memberId=${memberId}&from=2020-01-01T00:00:00Z&to=2100-01-01T00:00:00Z`,
      )
      .set("Authorization", `Bearer ${adminToken}`)
      .parse(binaryParser)
      .buffer(true)
      .expect(200);
    const rows = await parseXlsx(response.body as Buffer);
    expect(rows[0][1]).toBe("Тип");
    expect(rows).toHaveLength(2);
    expect(rows[1][1]).toBe("начисление");
    expect(rows[1][2]).toBe("50");
    expect(rows[1][6]).toBe("ЭКС-001");
    expect(rows[1][7]).toBe("1000");
  });

  it("cashier is not allowed; super admin must name the network", async () => {
    await request(app.getHttpServer())
      .get("/v1/admin/export/members")
      .set("Authorization", `Bearer ${cashierToken}`)
      .expect(403);

    const superAdmin = await employees.create({
      login: "root",
      password: PASSWORD,
      fullName: "Root",
      role: "super_admin",
      tenantId,
    });
    void superAdmin;
    const rootToken = await login(app, "root");
    await request(app.getHttpServer())
      .get("/v1/admin/export/members")
      .set("Authorization", `Bearer ${rootToken}`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/v1/admin/export/members?tenantId=${tenantId}`)
      .set("Authorization", `Bearer ${rootToken}`)
      .expect(200);
  });

  it("rejects an invalid period date", async () => {
    await request(app.getHttpServer())
      .get("/v1/admin/export/operations?from=not-a-date")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(400);
  });
});
