import { INestApplication, ValidationPipe } from "@nestjs/common";
import type { TestingModule } from "@nestjs/testing";
import postgres from "postgres";

export type AppAndModule = {
  app: INestApplication;
  moduleRef: TestingModule;
};

/** Mirrors main.ts bootstrap so tests exercise the real request pipeline. */
export async function bootApp(moduleRef: TestingModule): Promise<INestApplication> {
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.setGlobalPrefix("v1", { exclude: ["health"] });
  await app.init();
  return app;
}

/** Truncates every public table except platform config (system_settings). */
export async function truncateAll(): Promise<void> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    await client.unsafe(
      `DO $$ DECLARE t record; BEGIN
        FOR t IN SELECT tablename FROM pg_tables
                 WHERE schemaname = 'public' AND tablename <> 'system_settings' LOOP
          EXECUTE format('TRUNCATE TABLE %I CASCADE', t.tablename);
        END LOOP;
      END $$;`,
    );
  } finally {
    await client.end();
  }
}
