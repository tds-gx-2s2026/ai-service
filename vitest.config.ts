import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // evals/ uses node:test and runs in its own workflow (explore-evals.yml).
    exclude: ['**/node_modules/**', 'dist/**', 'evals/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/main.ts'],
      thresholds: { statements: 85, branches: 85, functions: 85, lines: 85 },
      reporter: ['text', 'json-summary', 'lcov'],
    },
  },
});
