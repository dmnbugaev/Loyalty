import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import postgres from "postgres";
import { AppModule } from "../src/app.module.js";
import { RateLimitService } from "../src/auth/rate-limit.service.js";
import { EmployeesService } from "../src/employees/employees.service.js";
import { bootApp, truncateAll } from "./helpers.js";

const PASSWORD = "SuperSecret1!";

describe("Auth (e2e)", () => {
  let app: INestApplication<App>;
  let employees: EmployeesService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleRef);
    employees = app.get(EmployeesService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await truncateAll();
    app.get(RateLimitService).reset();
    await employees.create({
      login: "admin",
      password: PASSWORD,
      fullName: "Test Admin",
      role: "super_admin",
    });
  });

  it("login with valid credentials returns a JWT and the employee", async () => {
    const response = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: PASSWORD })
      .expect(200); // POST default; controller normalizes to 200 via HttpCode in real use

    expect(response.body.accessToken).toBeDefined();
    expect((response.body.accessToken as string).split(".")).toHaveLength(3);
    expect(response.body.employee).toMatchObject({
      login: "admin",
      role: "super_admin",
      tenantId: null,
      status: "active",
    });
    expect(response.body.employee.passwordHash).toBeUndefined();
  });

  it("wrong password gets a generic 401", async () => {
    const wrong = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: "WrongPass1!" })
      .expect(401);
    const unknown = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "nobody", password: "Whatever1!" })
      .expect(401);
    // Same message: no hint whether the login exists.
    expect(wrong.body.message).toBe(unknown.body.message);
  });

  it("unknown login gets the same generic 401", async () => {
    await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "ghost", password: "Whatever1!" })
      .expect(401);
  });

  it("me returns the current employee for a valid token, 401 otherwise", async () => {
    const login = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: PASSWORD });
    const token: string = login.body.accessToken;

    await request(app.getHttpServer())
      .get("/v1/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(200)
      .expect((res) => {
        expect(res.body).toMatchObject({ login: "admin", role: "super_admin" });
      });

    await request(app.getHttpServer()).get("/v1/auth/me").expect(401);
    await request(app.getHttpServer())
      .get("/v1/auth/me")
      .set("Authorization", "Bearer not.a.token")
      .expect(401);
  });

  it("disabled employee can no longer use a previously issued token", async () => {
    const login = await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: PASSWORD });
    const token: string = login.body.accessToken;

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    await client`update employees set status = 'disabled' where login = 'admin'`;
    await client.end();

    await request(app.getHttpServer())
      .get("/v1/auth/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(401);
  });

  it("login writes success and failure history", async () => {
    await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: "nope" })
      .expect(401);
    await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: PASSWORD })
      .expect(200);

    const client = postgres(process.env.DATABASE_URL!, { max: 1 });
    const rows = (await client`select success from employee_login_history order by created_at`) as {
      success: boolean;
    }[];
    await client.end();
    expect(rows.map((r) => r.success)).toEqual([false, true]);
  });

  it("too many failed attempts returns 429", async () => {
    // AUTH_RATE_LIMIT_MAX=3 in test env
    for (let i = 0; i < 3; i += 1) {
      await request(app.getHttpServer())
        .post("/v1/auth/login")
        .send({ login: "admin", password: "bad" })
        .expect(401);
    }
    await request(app.getHttpServer())
      .post("/v1/auth/login")
      .send({ login: "admin", password: PASSWORD })
      .expect(429);
  });
});
