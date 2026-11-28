import { defineConfig } from "vitest/config";

// Only run TypeScript sources — `tsc` also emits compiled copies of the tests into dist/.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["dist/**", "node_modules/**"],
  },
});
