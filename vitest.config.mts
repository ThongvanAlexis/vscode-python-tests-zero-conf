import { defineConfig } from 'vitest/config';

// Unit tests only cover modules that do not import `vscode` (scan, framework choice, tree, run plans,
// and the Python helpers run for real against small projects in a temporary folder).
export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
    testTimeout: 60000,
  },
});
