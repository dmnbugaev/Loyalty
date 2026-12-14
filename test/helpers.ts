import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import postgres from 'postgres';

export type AppAndModule = {
  app: INestApplication;
  moduleRef: TestingModule;
};

type BlockedRequest = { method: string; url: string };
type GuardState = { __E2E_BLOCKED_OUTBOUND__?: BlockedRequest[] };

/** Outbound requests refused by the e2e network guard (see setup-e2e.ts). */
export function blockedOutboundRequests(): BlockedRequest[] {
  return (globalThis as GuardState).__E2E_BLOCKED_OUTBOUND__ ?? [];
}

export function clearBlockedOutboundRequests(): void {
  (globalThis as GuardState).__E2E_BLOCKED_OUTBOUND__ = [];
}

/** Mirrors main.ts bootstrap so tests exercise the real request pipeline. */
export async function bootApp(
  moduleRef: TestingModule,
): Promise<INestApplication> {
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.setGlobalPrefix('v1', { exclude: ['health'] });
  await app.init();
  return app;
}

/** Truncates every public table except platform config (system_settings). */
export async function truncateAll(): Promise<void> {
  const client = postgres(process.env.DATABASE_URL!, { max: 1 });
  try {
    await client.unsafe('SET client_min_messages = warning');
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
