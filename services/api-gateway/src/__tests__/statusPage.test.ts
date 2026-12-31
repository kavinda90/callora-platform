/** CAL-022 — the public status page says that a service is down, and nothing of the error. */
import { afterEach, expect, it, vi } from "vitest";
import { buildStatusReport } from "../observability.js";

afterEach(() => vi.unstubAllGlobals());

it("shows no error text and no internal address", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("connect ECONNREFUSED 10.0.0.7:4005");
  });
  const report = await buildStatusReport([{ service: "crm", url: "http://crm.internal:4005" }]);
  expect(report.services).toEqual([{ service: "crm", status: "down", latencyMs: null, error: "unreachable" }]);
  expect(JSON.stringify(report)).not.toMatch(/ECONNREFUSED|10\.0\.0\.7|internal/);
});
