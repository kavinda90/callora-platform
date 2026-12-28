/**
 * CAL-214 — an email larger than the parser's 100 KB gets through edge and the
 * gateway, unchanged and only with a login. Every other route keeps its limit.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import jwt from "jsonwebtoken";
import http from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { serve } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";
import { answers } from "./_helpers/recording-prisma";

const SECRET = vi.hoisted(() => {
  const secret = "test-nextauth-secret-0123456789abcdef";
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: secret,
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    REDIS_URL: "redis://127.0.0.1:1",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
  });
  delete process.env.SENTRY_DSN;
  return secret;
});
vi.mock("bullmq", () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", () => import("./_helpers/fake-ioredis"));
vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@callora/shared");
  const { prisma } = await import("./_helpers/recording-prisma");
  const { isStrongPassword, passwordChecks } = await vi.importActual<typeof import("../shared/src/auth/index")>("../shared/src/auth/index");
  return { ...actual, isStrongPassword, passwordChecks, prisma, default: prisma };
});

const seen: { method?: string; url?: string; body: string }[] = [];
let cookie: string | undefined;
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    cookie = req.headers.cookie;
    seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
    res.setHeader("set-cookie", "a=; Path=/api/ghl-oauth");
    res.end("upstream");
  });
});
beforeAll(async () => {
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  for (const name of ["IO_BUNDLE_URL", "CORE_BUNDLE_URL", "NOTIFICATION_SERVICE_URL", "CRM_SERVICE_URL"]) process.env[name] = url;
  answers["user.findUnique"] = () => ({
    tokenVersion: 0, organizationId: "org-a", role: "OWNER", emailVerified: true, organization: { status: "ACTIVE" },
  });
});
afterAll(() => {
  delete answers["user.findUnique"];
  upstream.close();
});

const token = jwt.sign({ userId: "u", organizationId: "org-a", role: "OWNER", tokenVersion: 0 }, SECRET);
/** As large as a template may be: both bodies full, with characters of three bytes. */
const LARGE = JSON.stringify({ htmlBody: "€".repeat(500_000), textBody: "x".repeat(500_000) });

describe.each(["bundles/edge/src/index.ts", "services/api-gateway/src/index.ts"])("%s", (entry) => {
  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    vi.resetModules();
    server = await serve((await loadApp(entry)) as never);
  }, 30_000);
  afterAll(() => server?.close());

  const send = (method: string, path: string, body: string, login = true) => {
    seen.length = 0;
    return fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(login ? { authorization: `Bearer ${token}` } : {}) },
      body,
    });
  };

  it.each([["POST", "/api/email-marketing/templates"], ["PATCH", "/api/email-marketing/automations/a?x=1"]])(
    "%s %s: the largest email arrives unchanged, and is counted once",
    async (method, path) => {
      const res = await send(method, path, LARGE);
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect([seen[0].url, seen[0].body === LARGE]).toEqual([path, true]);
      const before = Number(/remaining=(\d+)/.exec(res.headers.get("ratelimit") ?? "")?.[1]);
      const again = await send(method, path, "{}");
      expect(Number(/remaining=(\d+)/.exec(again.headers.get("ratelimit") ?? "")?.[1])).toBe(before - 1);
    },
  );

  it("without a login nothing is passed on", async () => {
    expect((await send("POST", "/api/email-marketing/templates", "{}", false)).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it("another route still takes no more than 100 KB", async () => {
    expect((await send("POST", "/api/contacts", LARGE)).status).toBe(413);
    expect(seen).toEqual([]);
  });
});

it("edge sets the address where the proxy does so for every request, not in its request hook", () => {
  const source = readFileSync("bundles/edge/src/index.ts", "utf8");
  expect(source).toMatch(/pathRewrite: \(_path, req\) => .*originalUrl/);
  expect(source).not.toMatch(/proxyReq\.path/);
});

it.each([
  ["core", ["/internal/qualify", "/internal/scrape", "/internal/ghl/push/booking", "/INTERNAL/qualify"]],
  // One of each service: none may depend on the one mounted before it.
  ["io", ["/internal/numbers/provision", "/internal/spend-cap/check", "/internal/deletion/cancel-subscription", "/internal/send-email", "/internal/outreach/call-result"]],
  ["edge", ["/internal/rate-limit/org-a/calls_minute/increment"]],
])("%s's internal routes need the token", async (bundle, paths) => {
  vi.resetModules();
  vi.stubEnv("INTERNAL_SERVICE_TOKEN", "t1");
  const server = await serve((await loadApp(`bundles/${bundle}/src/index.ts`)) as never);
  const ask = async (path: string, headers = {}) =>
    (await fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" })).status;
  for (const path of paths) {
    expect([path, await ask(path), await ask(path, { "x-internal-token": "t2" })]).toEqual([path, 401, 401]);
    expect(await ask(path, { "x-internal-token": "t1" })).not.toBe(401);
  }
  await server.close();
  vi.unstubAllEnvs();
  // Before every route, or a service mounted earlier answers without it.
  const source = readFileSync(`bundles/${bundle}/src/index.ts`, "utf8").replace(/^\s*(\/\/|\*).*$/gm, "");
  const at = source.indexOf('app.use("/internal", requireInternalToken');
  expect(at).toBeGreaterThan(0);
  for (const mount of ["mountCallingRoutes(app)", "mountBillingRoutes(app)", "app.use(create", "express.json("]) {
    const first = source.indexOf(mount);
    if (first >= 0) expect([mount, first > at]).toEqual([mount, true]);
  }
}, 30_000);

it.each(["/api/ghl-oauth", "/api/calendar-oauth"])("edge passes the browser's key on to %s, and its removal back (CAL-084)", async (path) => {
  vi.resetModules();
  const server = await serve((await loadApp("bundles/edge/src/index.ts")) as never);
  const res = await fetch(`http://127.0.0.1:${server.port}${path}/callback?code=a&state=b`, { headers: { cookie: "callora_connect_ghl=k" } });
  expect([cookie, res.headers.get("set-cookie")]).toEqual(["callora_connect_ghl=k", "a=; Path=/api/ghl-oauth"]);
  await server.close();
}, 30_000);

it("edge passes the whole address on", async () => {
  vi.resetModules();
  const server = await serve((await loadApp("bundles/edge/src/index.ts")) as never);
  seen.length = 0;
  await fetch(`http://127.0.0.1:${server.port}/api/email-marketing/lists/l1/import?a=b`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "multipart/form-data; boundary=x" },
    body: "--x--",
  });
  expect(seen).toEqual([{ method: "POST", url: "/api/email-marketing/lists/l1/import?a=b", body: "--x--" }]);
  await server.close();
}, 30_000);
