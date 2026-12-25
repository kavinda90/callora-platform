import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    alias: [{ find: /^(\.{1,2}\/.*)\.js$/, replacement: "$1.ts" }],
    include: ["tests/**/*.test.ts"],
    testTimeout: 5000,
    pool: "forks",
  },
});
