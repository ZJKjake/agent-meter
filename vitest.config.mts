import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Downloaded editors and release fixtures under out/ can contain their own tests.
    include: ['test/**/*.test.ts'],
  },
});
