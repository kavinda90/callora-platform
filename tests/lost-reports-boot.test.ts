/**
 * CAL-210 — production runs the bundles, not a service's index.ts: without the
 * line in bundles/io the timer for lost reports never runs there.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";

const source = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8").replace(/\/\/.*$/gm, "");

describe("the timer for lost reports is started", () => {
  it("by bootWorkers of the io bundle, which is called", () => {
    const bundle = source("bundles/io/src/index.ts");
    const boot = /async function bootWorkers\(\) \{[\s\S]*?\n\}/.exec(bundle)?.[0] ?? "";
    expect(boot).toContain("@callora/calling-service/dist/workers/lostReports.js");
    expect(boot).toMatch(/^\s*startLostReports\(\);/m);
    expect(bundle).toMatch(/^bootWorkers\(\);/m);
  });

  it("by calling-service on its own, outside tests", () => {
    expect(source("services/calling-service/src/index.ts")).toMatch(/NODE_ENV !== "test"[^}]*startLostReports\(\);/);
  });
});
