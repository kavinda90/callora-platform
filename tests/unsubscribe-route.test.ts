/**
 * CAL-206 — an unsubscribe gets through edge and the gateway whatever else came
 * from the same address: opens, clicks, unknown paths. With its body unchanged.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { request, serve } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  delete process.env.SENTRY_DSN;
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
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });
    res.statusCode = 204;
    res.end();
  });
});
beforeAll(async () => {
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.IO_BUNDLE_URL = process.env.NOTIFICATION_SERVICE_URL = url;
});
afterAll(() => void upstream.close());

describe.each(["bundles/edge/src/index.ts", "services/api-gateway/src/index.ts"])("%s", (entry) => {
  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    vi.resetModules();
    server = await serve((await loadApp(entry)) as never);
  }, 30_000);
  afterAll(() => server?.close());

  const send = (method: string, path: string, body?: string) =>
    request(server.port, path, {
      method,
      headers: { "x-forwarded-for": "203.0.113.9", ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body,
      timeoutMs: 5_000,
    });
  const LINK = "/api/email/unsubscribe?t=a.b%2Bc";

  it("both ways of unsubscribing arrive as they were sent", async () => {
    seen.length = 0;
    expect((await send("GET", LINK)).status).toBe(204);
    expect((await send("POST", LINK, "List-Unsubscribe=One-Click")).status).toBe(204);
    expect(seen).toEqual([
      { method: "GET", url: LINK, body: "" },
      { method: "POST", url: LINK, body: "List-Unsubscribe=One-Click" },
    ]);
  });

  it("still works when the address has used up every other limit", async () => {
    for (let sent = 0; sent < 1_300; sent += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, i) => send("GET", i % 2 ? "/api/cold-email/track/open/x/y.gif" : "/api/nothing")));
    }
    expect((await send("GET", "/api/cold-email/track/open/x/y.gif")).status).toBe(429);
    for (const method of ["GET", "POST"]) {
      const res = await send(method, LINK);
      expect([res.status, res.headers["ratelimit-policy"]]).toEqual([204, "6000;w=60"]);
    }
  }, 30_000);
});

it("the pages that the link leads to exist", () => {
  const route = readFileSync("services/notification-service/src/routes/emailCompliance.ts", "utf8");
  const page = "frontend/src/app/unsubscribe/[result]/page.tsx";
  expect(existsSync(page)).toBe(true);
  const results = new Set([...route.matchAll(/TENANT_ORIGIN\}\/unsubscribe\/(\w+)/g)].map((m) => m[1]));
  expect([...results].sort()).toEqual(["error", "success"]);
  for (const result of results) expect(readFileSync(page, "utf8")).toContain(`  ${result}: {`);
});
