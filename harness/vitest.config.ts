import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // Several tests run a control adapter over the whole corpus
    testTimeout: 20_000,
  },
});
