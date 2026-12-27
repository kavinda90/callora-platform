// CAL-221: a failed request answers with a fixed text, and no error text of the
// database or a vendor reaches an answer or a log.
import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { describeVendorError, vendorFailure } from "../shared/src/observability/vendorError";
import { logger } from "../shared/src/observability/logger";
import { serverError } from "../shared/src/observability/wire";

const SECRET = "Unique constraint: jane@customer.test";

it("serverError answers 500 with a fixed text and logs the route, not the text or the id", async () => {
  const log = vi.spyOn(logger, "error").mockReturnValue(undefined as never);
  const app = express();
  const router = express.Router();
  router.get("/notes/:id", (_req, res) => serverError(res, Object.assign(new Error(SECRET), { code: "P2002" })));
  router.get("/partly", (_req, res) => { res.write("x"); serverError(res, new Error(SECRET)); res.end(); });
  app.use("/API/crm", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
    return [res.status, await res.text()];
  };
  try {
    expect(await get("/api/crm/notes/n1")).toEqual([500, '{"error":"Internal server error"}']);
    expect(log.mock.calls[0][0]).toMatchObject({ kind: "request", route: "/api/crm/notes/:id", errorCode: "P2002" });
    expect(await get("/api/crm/partly")).toEqual([200, "x"]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/jane|n1/);
  } finally {
    server.close();
  }
});

describe("describeVendorError", () => {
  it("keeps a mail server's answer and Google's reason for a wrong key", () => {
    expect(describeVendorError({ name: "Error", code: "EAUTH", responseCode: 535, message: SECRET })).toEqual({
      name: "Error", status: undefined, code: "EAUTH", smtp: 535, reason: "request failed",
    });
    const wrongKey = { response: { status: 400, data: { error: { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } } }, message: SECRET };
    expect(describeVendorError(wrongKey)).toEqual({ name: "Error", status: 400, code: "API_KEY_INVALID", reason: "request rejected" });
    expect(vendorFailure("Search", wrongKey).message).toBe("Search: request rejected (status 400, API_KEY_INVALID)");
  });
});

it("no service answers 500 with an error's text or logs a whole error", () => {
  const root = resolve(__dirname, "../services");
  const found: string[] = [];
  // The development gateway can't import @callora/shared.
  for (const service of readdirSync(root).filter((s) => s !== "api-gateway")) {
    const src = join(root, service, "src");
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.includes("__tests__")) continue;
      const source = readFileSync(join(src, file), "utf8");
      for (const [text] of source.matchAll(/status\(50\d\)\s*\.json\(\{[^}]*?\.message|console\.\w+\([^;()]*, ?(?:err|error|e)\)/g)) {
        found.push(`${service}/${file}: ${text.replace(/\s+/g, " ")}`);
      }
    }
  }
  // Callora's own sentences: a missing vendor key, no phone number.
  expect(found.filter((f) => !/"(vendor_key_unavailable|no_available_number|number_not_provisioned|vendor_unavailable)"/.test(f))).toEqual([]);
});
