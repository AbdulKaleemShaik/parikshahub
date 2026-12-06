import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    // Scenario tests share one running stack; never run them in parallel.
    fileParallelism: false,
  },
});
