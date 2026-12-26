/**
 * CAL-088 — Vapi's webhook gets through edge and the gateway without a login,
 * with its bytes unchanged (they are signed), and nothing else under /api/vapi does.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "./_helpers/crash-guard";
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

const seen: { method?: string; url?: string; signature: unknown; body: string }[] = [];
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, signature: req.headers["x-vapi-signature"], body: Buffer.concat(chunks).toString() });
    res.end("upstream");
  });
});
beforeAll(async () => {
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  process.env.IO_BUNDLE_URL = process.env.CALLING_SERVICE_URL = url;
});
afterAll(() => void upstream.close());

describe.each(["bundles/edge/src/index.ts", "services/api-gateway/src/index.ts"])("%s", (entry) => {
  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    vi.resetModules();
    server = await serve((await loadApp(entry)) as never);
  }, 30_000);
  afterAll(() => server?.close());

  const send = (path: string, method = "POST", body: string | undefined = '{ "message" :  {"type":"x"} }') =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-vapi-signature": "abc" },
      body: method === "GET" ? undefined : body,
    });

  it("passes the exact bytes and the signature on, with its own limit", async () => {
    seen.length = 0;
    const res = await send("/api/vapi/webhook");
    expect(res.status).toBe(200);
    expect(res.headers.get("ratelimit-policy")).toBe("6000;w=60");
    expect(seen).toEqual([{ method: "POST", url: "/api/vapi/webhook", signature: "abc", body: '{ "message" :  {"type":"x"} }' }]);
  });

  it("a report of 1 MB passes", async () => {
    seen.length = 0;
    expect((await send("/api/vapi/webhook", "POST", JSON.stringify("x".repeat(1_000_000)))).status).toBe(200);
    expect(seen[0].body).toHaveLength(1_000_002);
  });

  it.each([
    ["GET", "/api/vapi/webhook"], ["POST", "/api/vapi/sync"], ["POST", "/api/vapi/webhook/x"],
    ["POST", "/api/vapi/webhook/../sync"], ["POST", "/api/vapi/webhook%2f..%2fsync"], ["POST", "//api/vapi/webhook"],
  ])("%s %s still needs a login", async (method, path) => {
    seen.length = 0;
    const res = await send(path, method);
    expect([401, 404]).toContain(res.status);
    expect(seen).toEqual([]);
  });
});
