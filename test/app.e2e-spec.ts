import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { App } from "supertest/types.js";
import { AppModule } from "../src/app.module.js";
import { bootApp } from "./helpers.js";

describe("Health (e2e)", () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = await bootApp(moduleFixture);
  });

  it("GET /health answers ok with the database up", () => {
    return request(app.getHttpServer())
      .get("/health")
      .expect(200)
      .expect((res) => {
        expect(res.body).toEqual({ status: "ok", db: "up" });
      });
  });

  it("GET /v1/auth/me without a token is 401", () => {
    return request(app.getHttpServer()).get("/v1/auth/me").expect(401);
  });

  afterAll(async () => {
    await app.close();
  });
});
