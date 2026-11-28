import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@quizsentinel/contracts': resolve(__dirname, 'packages/contracts/src/index.ts'),
      '@quizsentinel/ports': resolve(__dirname, 'packages/ports/src/index.ts'),
      '@quizsentinel/domain': resolve(__dirname, 'packages/domain/src/index.ts'),
      '@quizsentinel/application': resolve(__dirname, 'packages/application/src/index.ts'),
      '@quizsentinel/adapters': resolve(__dirname, 'packages/adapters/src/index.ts'),
      '@quizsentinel/ui': resolve(__dirname, 'packages/ui/src/index.ts'),
      '@quizsentinel/api': resolve(__dirname, 'apps/api/src/index.ts'),
      '@quizsentinel/worker': resolve(__dirname, 'apps/worker/src/index.ts'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    environmentMatchGlobs: [['tests/ui/**', 'jsdom']],
    include: ['tests/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      include: [
        'packages/*/src/**/*.{ts,tsx}',
        'packages/adapters/*/src/**/*.{ts,tsx}',
        'apps/*/src/**/*.{ts,tsx}',
      ],
      exclude: [
        'packages/ports/src/**/*.ts',
        '**/index.ts',
        '**/*.d.ts',
        '**/main.ts',
        '**/main.tsx',
      ],
      thresholds: {
        lines: 100,
        branches: 100,
        functions: 100,
        statements: 100,
        perFile: true,
      },
    },
  },
});
