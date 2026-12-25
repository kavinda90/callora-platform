import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 5000,
    pool: "forks",
    // As in the service configs, so tests can load service sources without shared/dist.
    alias: [
      { find: "@callora/shared", replacement: resolve(__dirname, "tests/_stubs/callora-shared.ts") },
      { find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1.ts" },
    ],
  },
});
