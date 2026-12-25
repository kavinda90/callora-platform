import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    testTimeout: 10000,
    pool: "forks",
    setupFiles: [resolve(__dirname, "../../tests/_setup/no-outside-network.ts"), "src/__tests__/helpers/setup.ts"],
    // Route modules read these at import time.
    env: {
      NODE_ENV: "test",
      NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
      DNC_HASH_PEPPER: "test-pepper",
      NOTIFICATION_SERVICE_URL: "http://notification.test",
      APP_URL: "http://app.test",
      TENANT_APP_ORIGIN: "http://app.test",
    },
    alias: [
      // Relative ".js" imports (CommonJS build) → ".ts" sources at test time.
      { find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1.ts" },
      // Resolve @callora/shared without needing shared/dist; every test file gets the
      // fuller mock from helpers/setup.ts via vi.mock.
      { find: "@callora/shared", replacement: resolve(__dirname, "../../tests/_stubs/callora-shared.ts") },
    ],
  },
});
