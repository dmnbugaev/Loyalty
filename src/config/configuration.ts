import { registerAs } from "@nestjs/config";

export const appConfig = registerAs("app", () => ({
  port: Number.parseInt(process.env.PORT ?? "3000", 10),
}));

export const databaseConfig = registerAs("database", () => ({
  url: process.env.DATABASE_URL ?? "",
}));
