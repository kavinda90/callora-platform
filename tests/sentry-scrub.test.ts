// CAL-114: only a short list of fields may reach Sentry. tests/crash-guard-process.test.ts
// checks the backend with the real SDK; this covers the copies and the frontend.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scrubEvent, scrubSpan } from "../shared/src/observability/sentryScrub";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
const ORIGINAL = "shared/src/observability/sentryScrub.ts";

it.each(["services/api-gateway/src/sentryScrub.ts", "frontend/src/lib/sentryScrub.ts"])("%s is the same filter", (copy) => {
  expect(read(copy)).toBe(read(ORIGINAL));
});

it.each([
  "shared/src/observability/sentry.ts",
  "services/api-gateway/src/observability.ts",
  "frontend/sentry.client.config.ts",
  "frontend/sentry.server.config.ts",
  "frontend/sentry.edge.config.ts",
])("%s uses it for errors and for sampled requests", (setup) => {
  const source = read(setup);
  expect(source.match(/\.init\(\{/g)).toHaveLength(1);
  expect(source).toMatch(/\bbeforeSend: scrubEvent,/);
  expect(source).toMatch(/\bbeforeSendTransaction: scrubEvent,/);
  expect(source).not.toMatch(/sendDefaultPii|replay/i);
});

describe("the filter", () => {
  it("keeps what is needed to find the problem and drops the rest, unknown fields included", () => {
    const span = {
      span_id: "s", op: "http.client", description: "GET https://maps.test/x?key=PRIVATE",
      data: { "http.method": "GET", "url.full": "https://maps.test/x?key=PRIVATE", "http.request.header.cookie": "PRIVATE" },
    };
    const event = scrubEvent({
      event_id: "e", level: "error", transaction: "GET /a?token=PRIVATE",
      exception: { values: [{ type: "TypeError", value: "boom" }] },
      tags: { request_id: "r1" },
      request: { method: "GET", url: "https://app.test/a?token=PRIVATE#PRIVATE", headers: { a: "PRIVATE" }, cookies: { a: "PRIVATE" }, data: "PRIVATE", query_string: "PRIVATE", env: { a: "PRIVATE" }, later: "PRIVATE" },
      user: { ip_address: "PRIVATE" }, extra: { a: "PRIVATE" }, breadcrumbs: [{ message: "PRIVATE" }],
      contexts: { runtime: { name: "node" }, trace: { trace_id: "t", data: { "http.route": "/a", "http.target": "/a?PRIVATE" }, later: "PRIVATE" }, nextjs: { request_path: "PRIVATE" } },
      spans: [span],
    });
    expect(JSON.stringify(event)).not.toContain("PRIVATE");
    expect(event).toMatchObject({
      event_id: "e", transaction: "GET /a", tags: { request_id: "r1" },
      exception: { values: [{ type: "TypeError", value: "boom" }] },
      request: { method: "GET", url: "https://app.test/a" },
      contexts: { runtime: { name: "node" }, trace: { trace_id: "t", data: { "http.route": "/a" } } },
      spans: [{ span_id: "s", op: "http.client", description: "GET https://maps.test/x", data: { "http.method": "GET" } }],
    });
  });

  it("accepts events with odd or missing parts", () => {
    expect(scrubEvent({})).toEqual({});
    expect(scrubEvent({ request: "PRIVATE", contexts: null, spans: [null, "x"] })).toEqual({ request: {}, contexts: {}, spans: [null, "x"] });
    expect(scrubSpan({ data: null })).toEqual({ data: {} });
  });
});
