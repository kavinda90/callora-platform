/**
 * CAL-086 criterion 4 — a refused CORS origin, in the real edge bundle and the
 * real gateway: 403, no CORS headers, no log line, no error count, no Sentry
 * event, no route reached. Allowed and missing origins work as before.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Module from "node:module";
import { request, serve } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";
import { calls } from "./_helpers/recording-prisma";
import { registry } from "@callora/shared";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    REDIS_URL: "redis://127.0.0.1:1",
    SENTRY_DSN: "http://key@127.0.0.1:1/1",
    TENANT_APP_ORIGIN: "http://app.test",
    ADMIN_APP_ORIGIN: "http://admin.test",
  });
});

const logged = vi.hoisted(() => [] as unknown[]);
const captured = vi.hoisted(() => [] as unknown[]);
const sentry = vi.hoisted(() => ({
  init: () => undefined,
  withScope: (fn: (scope: unknown) => void) => fn({ setTag: () => undefined }),
  captureException: (err: unknown) => void captured.push(err),
  setContext: () => undefined,
  onUnhandledRejectionIntegration: () => ({ name: "OnUnhandledRejection" }),
}));

vi.mock("@sentry/node", () => ({ ...sentry, default: sentry }));
vi.mock("../shared/src/observability/logger", () => {
  const record = (...args: unknown[]) => void logged.push(args);
  const logger = { info: record, warn: record, error: record, debug: record, child: () => logger };
  return { logger, withRequestId: () => logger };
});
vi.mock("bullmq", () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", () => import("./_helpers/fake-ioredis"));
vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@callora/shared");
  const { prisma } = await import("./_helpers/recording-prisma");
  return { ...actual, prisma, default: prisma };
});

// The gateway loads Sentry with require(), which vi.mock does not see.
const loader = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
const load = loader._load;

vi.setConfig({ testTimeout: 30_000 });

let hits = 0;
let upstream: http.Server;

beforeAll(async () => {
  loader._load = function (this: unknown, id: string, ...rest: unknown[]) {
    return id === "@sentry/node" ? sentry : load.call(this, id, ...rest);
  };
  upstream = http.createServer((req, res) => {
    hits++;
    req.resume();
    res.end("upstream");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  // Read by the entry points when they are imported, which is after this.
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.CORE_BUNDLE_URL = process.env.IO_BUNDLE_URL = url;
  for (const name of ["AUTH", "CAMPAIGN", "LEAD", "CALLING", "CRM", "BILLING", "PLATFORM", "NOTIFICATION", "ANALYTICS"]) {
    process.env[`${name}_SERVICE_URL`] = url;
  }
});
afterAll(async () => {
  loader._load = load;
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
});

async function errorCount(): Promise<number> {
  const metric = await registry.getSingleMetric("callora_errors_total")?.get();
  return metric ? metric.values.reduce((sum, v) => sum + v.value, 0) : 0;
}

const REFUSED = [
  "http://evil.test",
  "null",
  "http://APP.test",
  "http://app.test.evil.test",
  "https://app.test",
  "http://app.test:8080",
];
const ROUTES: [string, string][] = [
  ["GET", "/health"],
  ["GET", "/api/status"],
  ["POST", "/api/auth/login"],
  ["GET", "/api/me/status"],
  ["GET", "/api/developer/keys"],
  ["POST", "/api/platform/auth/login"],
  ["GET", "/api/contacts"],
  ["POST", "/api/v1/leads"],
  ["OPTIONS", "/api/contacts"],
  ["GET", "/nothing/here"],
];

type App = { _router: { stack: { name: string; handle: (...args: unknown[]) => void }[] } };

const corsHeaders = (headers: http.IncomingHttpHeaders) => Object.keys(headers).filter((h) => h.startsWith("access-control-"));

describe.each(["bundles/edge/src/index.ts", "services/api-gateway/src/index.ts"])("refused origin: %s", (entry) => {
  let server: Awaited<ReturnType<typeof serve>>;
  let app: App;
  const consoleLines: unknown[] = [];

  beforeAll(async () => {
    app = (await loadApp(entry)) as unknown as App;
    server = await serve(app as never);
    await new Promise((r) => setTimeout(r, 100)); // Sentry starts without being awaited
  }, 30_000);
  afterAll(async () => {
    await server?.close();
  });
  beforeEach(() => {
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void consoleLines.push(args));
    }
    consoleLines.length = logged.length = captured.length = calls.length = 0;
    hits = 0;
    return () => vi.restoreAllMocks();
  });

  const send = (method: string, path: string, origin?: string) =>
    request(server.port, path, {
      method,
      body: method === "POST" ? '{"email":"a@b.test","password":"x"}' : undefined,
      headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
    });

  it("answers 403 without CORS headers, log lines, error counts, Sentry events or reaching a route", async () => {
    const errors = await errorCount();
    for (const origin of REFUSED) {
      for (const [method, path] of ROUTES) {
        const res = await send(method, path, origin);
        expect(res.status, `${origin} ${method} ${path}`).toBe(403);
        expect(res.body).toBe('{"error":"Bad request"}');
        expect(corsHeaders(res.headers)).toEqual([]);
      }
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(logged).toEqual([]);
    expect(consoleLines).toEqual([]);
    expect(captured).toEqual([]);
    expect(await errorCount()).toBe(errors);
    expect(hits).toBe(0);
    expect(calls).toEqual([]);
  });

  // Without this, "no Sentry event" above could pass because Sentry never started.
  it("hands a real failure to Sentry, and no client mistake", async () => {
    const bad = await request(server.port, "/api/v1/leads", {
      method: "POST",
      body: "{not json",
      headers: { "content-type": "application/json" },
    });
    // Bad JSON is the client's own mistake: answered 400, not sent to Sentry.
    expect(bad.status).toBe(400);
    expect(captured).toEqual([]);
    const handler = app._router.stack.find((layer) => layer.name === "sentryErrorHandler")!;
    const boom = new Error("boom");
    handler.handle(boom, { path: "/x" }, {}, () => undefined);
    expect(captured).toEqual([boom]);
  });

  it.each(["http://app.test", "http://admin.test"])("still allows %s", async (origin) => {
    const res = await send("GET", "/health", origin);
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(origin);
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    const preflight = await send("OPTIONS", "/api/contacts", origin);
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
  });

  it("still serves a request with no origin, and lets an allowed one through to the route", async () => {
    expect((await send("GET", "/health")).status).toBe(200);
    expect((await send("POST", "/api/v1/leads")).status).toBe(200);
    expect((await send("POST", "/api/v1/leads", "http://app.test")).status).toBe(200);
    expect(hits).toBe(2);
  });
});
