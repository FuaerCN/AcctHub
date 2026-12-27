import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    maxWorkers: 1,
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'],
    exclude: ['**/*.pg.test.ts'],
  },
});
