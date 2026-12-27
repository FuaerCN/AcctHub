import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['packages/**/*.pg.test.ts', 'apps/**/*.pg.test.ts'],
    testTimeout: 20000,
    pool: 'threads',
    maxWorkers: 1,
  },
});
