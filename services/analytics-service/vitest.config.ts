import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    setupFiles: [resolve(__dirname, "../../tests/_setup/no-outside-network.ts")],
    globals: true,
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    testTimeout: 10000,
    pool: "forks",
    env: { NODE_ENV: "test" },
    alias: [
      // Relative ".js" imports (CommonJS build) → ".ts" sources at test time.
      { find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1.ts" },
      // Tests vi.mock @callora/shared; this only lets Vite resolve it without shared/dist.
      { find: "@callora/shared", replacement: resolve(__dirname, "../../tests/_stubs/callora-shared.ts") },
    ],
  },
});
