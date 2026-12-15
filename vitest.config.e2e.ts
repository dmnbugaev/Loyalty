import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['test/**/*.e2e-spec.ts'],
    setupFiles: ['./test/setup-e2e.ts'],
    // One shared test database: files must not run in parallel.
    fileParallelism: false,
    // Booting the full AppModule against a real Postgres (plus a busy dev
    // machine) regularly exceeds the 10s default hook timeout.
    hookTimeout: 60_000,
    testTimeout: 120_000,
  },
});
