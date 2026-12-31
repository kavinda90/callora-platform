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

/** Callora's own sentences, and one start-up line that no request reaches. */
const ALLOWED = [
  '"vendor_key_unavailable"', '"no_available_number"', '"number_not_provisioned"', '"vendor_unavailable"', '"[otel] disabled:"',
];
const SECRET = "Unique constraint: jane@customer.test";

it("serverError answers 500 with a fixed text and logs the route, not the text or the id", async () => {
  const log = vi.spyOn(logger, "error").mockReturnValue(undefined as never);
  const app = express();
  const router = express.Router();
  router.get("/notes/:id", (_req, res) => serverError(res, Object.assign(new Error(SECRET), { code: "P2002" })));
  router.get("/partly", (_req, res) => { res.write("x"); setTimeout(() => serverError(res, new Error(SECRET)), 50); });
  app.use("/API/crm", router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`);
    return [res.status, await res.text()];
  };
  try {
    expect(await get("/api/crm/notes/n1")).toEqual([500, '{"error":"Internal server error"}']);
    expect(log.mock.calls[0][0]).toMatchObject({ kind: "request", route: "/api/crm/notes/:id", method: "GET", status: 500, errorCode: "P2002" });
    // Cut off, so it can't be taken for a whole answer.
    await expect(get("/api/crm/partly")).rejects.toThrow();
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
    expect(describeVendorError(Object.assign(new Error("OOM command not allowed: jane"), { name: "ReplyError" }))).toMatchObject({ code: "OOM" });
    expect(describeVendorError({ httpStatus: 503 })).toMatchObject({ status: 503, reason: "vendor error" });
    expect(vendorFailure("Search", wrongKey).message).toBe("Search: request rejected (status 400, API_KEY_INVALID)");
  });
});

/** Helpers that give a name, a code or a fixed sentence. Read one before adding it here. */
const SAFE =
  /\b(?:describeVendorError|describeError|stripeErrorForLog|publicStripeMessage|errorForLog|errorCode|redactErr|errorReason|failureReason|safe|describe)\(\s*(?:err|error|e)(?: instanceof DeletionError \? err\.reason : err)?\s*\)|refusalAnswer\(err\)\?\.error|\(err as \{ code\?: unknown \} \| null\)\?\.code|refusal\?\.error/g;

/** What stands between the bracket at `from` and its partner; text in quotes doesn't count. */
function bracketed(source: string, from: number): string {
  let depth = 0;
  for (const part of source.slice(from).matchAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|[()]/g)) {
    if (part[0] === "(") depth++;
    else if (part[0] === ")" && --depth === 0) return source.slice(from, from + part.index! + 1);
  }
  return source.slice(from);
}

/** Uses of an error in a log line or a 5xx answer that could hold its text. */
function rawErrors(source: string): string[] {
  const found: string[] = [];
  for (const m of source.matchAll(/\b(?:console|logger)\.(?:log|info|warn|error)(?=\()|status\(50\d\)\s*\.(?:json|send)(?=\()/g)) {
    const text = bracketed(source, m.index! + m[0].length);
    const rest = text
      .replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*/g, '""')
      // What is allowed: the safe description, and fields that hold no text.
      .replace(SAFE, "")
      .replace(/\b(?:list|recipientId)[^{}]*\berror(?:, code|: result\.[^}]*)/g, "")
      .replace(/\(?\b(?:err|error|e)\b(?: as [^()]*\))?\??\.(?:name|code|status|httpStatus|outcome|state|type|kind|current|limit|units|blocked|source|vendor|cap|reason|leadId)\b/g, "")
      .replace(/\b(?:err|error)(?: instanceof \w+|\??:|: unknown)/g, "")
      .replace(/\((?:err|error|e)\) =>/g, "");
    if (/\b(?:err|error|e)\b/.test(rest)) found.push(m[0] + text.replace(/\s+/g, " ").slice(0, 160));
  }
  return found;
}

describe("the source check", () => {
  it.each([
    "res.status(500).json({ error: err.message });",
    "res.status(500).send(String(err));",
    "res.status(503).json({ message: (err as Error).message });",
    'console.error("x (y):", err);',
    'console.error(\n  `[x] ${id}:`,\n  err\n);',
    'logger.warn({ err, id }, "x");',
    'logger.warn({ err: (err as Error)?.message }, "x");',
    "console.warn(`failed: ${err}`);",
  ])("sees %j", (line) => expect(rawErrors(line)).toHaveLength(1));

  it.each([
    'console.error("[x] error:", describeVendorError(err));',
    'logger.error({ err: describeVendorError(err), id }, "err");',
    'console.error("x", { name: (err as Error)?.name, code: err.code });',
    'res.status(500).json({ error: "internal_error" });',
  ])("allows %j", (line) => expect(rawErrors(line)).toEqual([]));
});

it("no service logs an error's own text or answers 5xx with it", () => {
  const root = resolve(__dirname, "../services");
  const found: string[] = [];
  // The development gateway can't import @callora/shared.
  for (const service of readdirSync(root).filter((s) => s !== "api-gateway")) {
    const src = join(root, service, "src");
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.includes("__tests__")) continue;
      for (const text of rawErrors(readFileSync(join(src, file), "utf8"))) found.push(`${service}/${file}: ${text}`);
    }
  }
  expect(found.filter((f) => !ALLOWED.some((a) => f.includes(a)))).toEqual([]);
});

it("the production status page and a refused upload answer without the error's text (CAL-022)", () => {
  const read = (file: string) => readFileSync(resolve(__dirname, "..", file), "utf8");
  expect(read("bundles/edge/src/index.ts")).not.toMatch(/\berr(?:or)?\.message|String\(err/);
  expect(read("services/calling-service/src/routes/compliance.ts")).not.toMatch(/error: err\.message/);
});
