import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'fixtures/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'examples/react-native/**', 'refs/**'],
    testTimeout: 30000,
  },
});
