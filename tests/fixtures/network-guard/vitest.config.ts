import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    root: __dirname,
    setupFiles: [resolve(__dirname, "../../_setup/no-outside-network.ts")],
    include: ["*.fixture.ts"],
    pool: "forks",
  },
});
