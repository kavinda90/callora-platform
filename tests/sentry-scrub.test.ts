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
  "frontend/src/components/start-error-reports.tsx",
  "frontend/sentry.server.config.ts",
  "frontend/sentry.edge.config.ts",
])("%s uses it for errors and for sampled requests", (setup) => {
  const source = read(setup);
  expect(source.match(/\.init\(\{/g)).toHaveLength(1);
  expect(source).toMatch(/\bbeforeSend: scrubEvent,/);
  expect(source).toMatch(/\bbeforeSendTransaction: scrubEvent,/);
  expect(source).toMatch(/\btracesSampler: sampleAt\(/);
  expect(source).toMatch(/\btracePropagationTargets: \[\],/);
  expect(source).not.toMatch(/sendDefaultPii|replay|tracesSampleRate:/i);
});

// CAL-123: a page made at build time would have no address for the reports, and no error.
it.each([
  ["frontend/src/app/(dashboard)/layout.tsx", /getServerSession\(/],
  ["frontend/src/app/onboarding/page.tsx", /getServerSession\(/],
  ["frontend/src/app/admin/layout.tsx", /await cookies\(\)/],
])("%s starts them, and is rendered on each request", (page, onRequest) => {
  expect(read(page)).toContain("<ErrorReports />");
  expect(read(page)).toMatch(onRequest);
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

  it("a page's address in a stack frame loses its private parts, a package's name stays", () => {
    const frames = [
      { filename: "https://app.test/contacts?q=PRIVATE#PRIVATE", abs_path: "https://app.test/a%40PRIVATE.test/x", lineno: 1 },
      { filename: "/repo/node_modules/@sentry/node/build/index.js", vars: { a: "PRIVATE" } },
      { filename: "<anonymous>" },
    ];
    const event = scrubEvent({ exception: { values: [{ type: "Error", value: "boom", stacktrace: { frames } }] } });
    expect(event?.exception.values[0]).toEqual({
      type: "Error",
      value: "boom",
      stacktrace: {
        frames: [
          { filename: "https://app.test/contacts", abs_path: "https://app.test/[masked]/x", lineno: 1 },
          { filename: "/repo/node_modules/@sentry/node/build/index.js" },
          { filename: "<anonymous>" },
        ],
      },
    });
  });

  it("a database error keeps its kind, not its text", () => {
    const event = scrubEvent({
      message: "Invalid `prisma.contact.create()` invocation: PRIVATE",
      logentry: { message: "Invalid `prisma.x()` PRIVATE", params: ["PRIVATE"] },
      exception: { values: [{ type: "PrismaClientValidationError", value: "PRIVATE" }, { type: "Error", value: "Invalid `prisma.lead.update()`: PRIVATE" }] },
    });
    expect(JSON.stringify(event)).not.toContain("PRIVATE");
    expect(event?.exception.values[0]).toEqual({ type: "PrismaClientValidationError", value: "[database error]" });
  });

  it.each([
    ["POST /dnc/%2B14155550123", "POST /dnc/[masked]"],
    ["GET /dnc/+1 (415) 555-0123/x", "GET /dnc/[masked]/x"],
    ["GET https://cal.test/calendars/a%40b.test/events?x=1", "GET https://cal.test/calendars/[masked]/events"],
    ["GET /contacts/clx0123456789abc/2026", "GET /contacts/clx0123456789abc/2026"],
    ["GET /bad/%E0%A4%A", "GET /bad/%E0%A4%A"],
  ])("masks phone numbers and addresses in %s", (from, to) => {
    const event = scrubEvent({
      transaction: from, request: { url: from }, tags: { path: from, other: from },
      spans: [{ op: "http.client", description: from, data: {} }],
    });
    expect(event).toEqual({
      transaction: to, request: { method: undefined, url: to }, tags: { path: to },
      spans: [{ op: "http.client", description: to, data: {} }],
    });
  });

  it("keeps only the first word of a database command, whose key can hold an address", () => {
    expect(scrubSpan({ op: "db", description: "incr ratelimit:ip:203.0.113.77:signup" })).toEqual({ op: "db", description: "incr", data: {} });
    expect(scrubSpan({ description: "get PRIVATE" })).toEqual({ description: "get", data: {} });
  });

  it("drops top-level fields it doesn't know, links and local variables", () => {
    const event = scrubEvent({
      later: "PRIVATE", spans: [{ links: ["PRIVATE"] }],
      exception: { values: [{ stacktrace: { frames: [{ lineno: 1, vars: { password: "PRIVATE" } }] } }] },
    });
    expect(event).toEqual({ spans: [{ data: {} }], exception: { values: [{ stacktrace: { frames: [{ lineno: 1 }] } }] } });
  });

  it("drops an event it can't filter, and doesn't throw", () => {
    expect(scrubEvent(Object.freeze({ later: "PRIVATE" }))).toBeNull();
  });

  it("accepts events with odd or missing parts", () => {
    expect(scrubEvent({})).toEqual({});
    expect(scrubEvent({ request: "PRIVATE", contexts: null, spans: [null, "x"] })).toEqual({ request: {}, contexts: {}, spans: [null, "x"] });
    expect(scrubSpan({ data: null })).toEqual({ data: {} });
  });
});
