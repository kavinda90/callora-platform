import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    setupFiles: [resolve(__dirname, "tests/_setup/no-outside-network.ts")],
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 5000,
    pool: "forks",
    // As in the service configs, so tests can load service sources without shared/dist.
    alias: [
      // CAL-067: bundles import the services' built files; load the sources instead.
      { find: /^@callora\/(api-gateway|[a-z]+-service)\/dist\/(.*)\.js$/, replacement: resolve(__dirname, "services/$1/src/$2.ts") },
      { find: "@callora/shared", replacement: resolve(__dirname, "tests/_stubs/callora-shared.ts") },
      { find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1.ts" },
    ],
  },
});
