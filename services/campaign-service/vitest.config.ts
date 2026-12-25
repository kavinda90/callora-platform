import { defineConfig } from "vitest/config";
import { resolve } from "path";

// Only run TypeScript sources — `tsc` also emits compiled copies of the tests into dist/.
export default defineConfig({
  test: {
    setupFiles: [resolve(__dirname, "../../tests/_setup/no-outside-network.ts")],
    include: ["src/**/*.test.ts"],
    exclude: ["dist/**", "node_modules/**"],
    // As in the other services: lets tests load @callora/shared without shared/dist.
    alias: [{ find: "@callora/shared", replacement: resolve(__dirname, "../../tests/_stubs/callora-shared.ts") }],
  },
});
