/**
 * CAL-086 — request metrics in every bundle and service that records them: the
 * route label is bounded (criteria 1, 2) and one request counts once (criterion 3).
 * The real entry points are loaded; Redis, BullMQ, Prisma and upstreams are faked.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { relative } from "node:path";
import { ROOT, entryPoints, request, serve } from "./_helpers/crash-guard";
import { loadApp } from "./_helpers/load-app";
import { answers } from "./_helpers/recording-prisma";
import { registry } from "@callora/shared";

vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    PLATFORM_JWT_SECRET: "test-platform-secret-0123456789abcdef",
    DNC_HASH_PEPPER: "test-pepper",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    REDIS_URL: "redis://127.0.0.1:1",
    TENANT_APP_ORIGIN: "http://app.test",
    ADMIN_APP_ORIGIN: "http://admin.test",
  });
  delete process.env.SENTRY_DSN;
});

vi.mock("../shared/src/observability/logger", () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger };
  return { logger, withRequestId: () => logger };
});
vi.mock("bullmq", () => import("./_helpers/fake-bullmq"));
vi.mock("ioredis", () => import("./_helpers/fake-ioredis"));
vi.mock("@callora/shared", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@callora/shared");
  const { prisma } = await import("./_helpers/recording-prisma");
  return { ...actual, prisma, default: prisma };
});

vi.setConfig({ testTimeout: 60_000 });

const ID = "zq9x"; // marks every caller-chosen part of a path
const METHODS = ["GET", "GET", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "PROPFIND", "PURGE"];

/** One of everything a caller can vary. `n` makes it unique. */
function paths(n: number): string[] {
  const id = `${ID}-${n}-5f0c2b9e-1111-4222-8333-${String(n).padStart(12, "0")}`;
  return [
    `/${id}`,
    `/nope/${id}`,
    `/NoPe/${id}?q=${id}`,
    `//api//${id}`,
    `/%2Fapi%2F${id}`,
    `/api%2Fcontacts/${id}`,
    `/..%2f${id}`,
    `/%E0%A4%A/${id}`,
    `/health/${id}`,
    `/metrics/${id}`,
    `/api/${id}`,
    `/api/status/${id}`,
    `/api/contacts/${id}`,
    `/API/CoNtAcTs/%41${id}/${id}`,
    `/api/campaigns/${id}/leads/${id}`,
    `/Api/Leads/${id}`,
    `/api/v1/leads/${id}`,
    `/api/billing/webhook/${id}`,
    `/api/vapi/${id}`,
    `/api/auth/${id}`,
    `/API/AUTH/${id}`,
    `/api/me/${id}`,
    `/Api/Me/${id}`,
    `/api/developer/keys/${id}`,
    `/api/audit-log/${id}`,
    `/api/platform/${id}`,
    `/api/platform/organizations/${id}`,
    `/API/Platform/AUTH/login/${id}`,
    `/api/settings/${id}`,
    `/api/email/${id}`,
    `/api/cold-email/track/${id}`,
    `/internal/${id}`,
    `/internal/rate-limit/${id}/${id}`,
    `/webhooks/${id}`,
  ];
}

// Signed-in users are limited per user, so each round signs in as its own.
const tokenFor = (userId: string) =>
  jwt.sign({ userId, organizationId: "org-a", role: "OWNER", tokenVersion: 0 }, "test-nextauth-secret-0123456789abcdef");

interface Series {
  labels: Record<string, string>;
  value: number;
}

async function series(): Promise<Series[]> {
  const metric = await registry.getSingleMetric("callora_http_requests_total")!.get();
  return metric.values as unknown as Series[];
}

const total = (s: Series[]) => s.reduce((sum, v) => sum + v.value, 0);
const keys = (s: Series[]) => s.map((v) => `${v.labels.method} ${v.labels.route} ${v.labels.status}`).sort();

async function resetMetrics(): Promise<void> {
  registry.getSingleMetric("callora_http_requests_total")!.reset();
  registry.getSingleMetric("callora_http_request_duration_seconds")?.reset();
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 20 });

const settle = () => new Promise((r) => setTimeout(r, 50));

const entries = entryPoints()
  .map((f) => relative(ROOT, f))
  // The gateway records no HTTP metrics; worker processes serve no routes.
  .filter((e) => !e.endsWith("worker.ts") && !e.includes("api-gateway"));

let fakeBundle: http.Server;
beforeAll(async () => {
  fakeBundle = http.createServer((req, res) => {
    req.resume();
    res.end("{}");
  });
  await new Promise<void>((r) => fakeBundle.listen(0, "127.0.0.1", () => r()));
  // Read by edge when it is imported, which is after this.
  process.env.CORE_BUNDLE_URL = process.env.IO_BUNDLE_URL = `http://127.0.0.1:${(fakeBundle.address() as AddressInfo).port}`;
  answers["user.findUnique"] = () => ({
    tokenVersion: 0,
    organizationId: "org-a",
    role: "OWNER",
    emailVerified: true,
    organization: { status: "ACTIVE" },
  });
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterAll(async () => {
  fakeBundle.closeAllConnections();
  await new Promise((r) => fakeBundle.close(r));
  agent.destroy();
  vi.restoreAllMocks();
});

it("covers every bundle and every service that serves HTTP", () => {
  expect(entries.filter((e) => e.startsWith("bundles/")).length).toBe(3);
  expect(entries.filter((e) => e.startsWith("services/")).length).toBeGreaterThanOrEqual(9);
});

describe.each(entries)("metrics: %s", (entry) => {
  let server: Awaited<ReturnType<typeof serve>>;
  let block = 0;

  beforeAll(async () => {
    server = await serve((await loadApp(entry)) as never);
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });
  beforeEach(resetMetrics);

  /**
   * About 1,000 requests, each path different. Addresses start over in every
   * round, so both rounds meet the rate limiters in the same way. One address
   * sends enough to be refused with 429 where there is a limiter.
   */
  async function round(seed: number): Promise<number> {
    const net = ++block;
    const token = tokenFor(`u-${net}`);
    const jobs: (() => Promise<unknown>)[] = [];
    const send = (path: string, method: string, ip: string, auth?: string) => () =>
      request(server.port, path, {
        method,
        agent,
        timeoutMs: 20_000,
        headers: { "x-forwarded-for": ip, ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      });
    let n = seed;
    for (let i = 0; i < 25; i++) {
      for (const [j, path] of paths(n++).entries()) {
        // Method and login depend only on the position, so both rounds send the same mix.
        jobs.push(send(path, METHODS[(i + j) % METHODS.length], `198.${net}.${i}.${j}`, i % 3 === 0 ? token : undefined));
      }
    }
    for (let i = 0; i < 5; i++) jobs.push(send("/health", "GET", `198.${net}.200.${i}`), send("/metrics", "GET", `198.${net}.201.${i}`));
    for (let i = 0; i < 230; i++) {
      const path = ["/api/contacts/", "/api/platform/organizations/", "/api/auth/"][i % 3];
      jobs.push(send(`${path}${ID}-burst-${n++}`, "GET", `198.${net}.250.1`));
    }
    for (let i = 0; i < jobs.length; i += 20) await Promise.all(jobs.slice(i, i + 20).map((job) => job()));
    await settle();
    return jobs.length;
  }

  it("keeps a small fixed set of label sets and counts every request exactly once", async () => {
    const sentA = await round(1);
    const a = await series();
    expect(sentA).toBeGreaterThanOrEqual(1000);
    expect(total(a)).toBe(sentA);

    await resetMetrics();
    const sentB = await round(100_000);
    const b = await series();
    expect(total(b)).toBe(sentB);

    for (const { labels } of [...a, ...b]) {
      expect(labels.route.toLowerCase()).not.toContain(ID);
      expect(labels.route).toMatch(/^(unmatched|\/[A-Za-z0-9/_:*.-]*)$/);
    }
    // Different ids and nothing else: no label set that the first round did not make.
    expect(keys(b).filter((k) => !keys(a).includes(k))).toEqual([]);
    expect(new Set(a.map((v) => v.labels.route)).size).toBeLessThanOrEqual(25);
    expect(a.length).toBeLessThanOrEqual(250);

    const histogram = await registry.getSingleMetric("callora_http_request_duration_seconds")!.get();
    const counted = (histogram.values as unknown as { metricName?: string; value: number }[])
      .filter((v) => v.metricName?.endsWith("_count"))
      .reduce((sum, v) => sum + v.value, 0);
    expect(counted).toBe(sentB);
  });

  it("answers an unknown method without making a label for it", async () => {
    const res = await request(server.port, `/${ID}`, { method: "BREW" }).catch(() => ({ status: 400 }));
    await settle();
    expect(res.status).toBe(400);
    expect(await series()).toEqual([]);
  });

  it("labels a matched route with its mount path and pattern, whatever the case", async () => {
    await request(server.port, "/HeAlTh");
    await request(server.port, `/nothing/${ID}`);
    await settle();
    expect(keys(await series())).toEqual(["GET /health 200", "GET unmatched 404"]);
  });
});

describe("metrics: edge route labels", () => {
  let server: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    vi.resetModules();
    server = await serve((await loadApp("bundles/edge/src/index.ts")) as never);
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  async function labelFor(path: string, method = "GET", auth?: string): Promise<string[]> {
    const shared = await import("@callora/shared");
    const counter = shared.registry.getSingleMetric("callora_http_requests_total")!;
    counter.reset();
    await request(server.port, path, {
      method,
      headers: { "x-forwarded-for": "203.0.113.9", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
    });
    await settle();
    return keys((await counter.get()).values as unknown as Series[]);
  }

  it.each<[string, string]>([
    ["/API/Contacts/abc", "GET /api/contacts/* 401"],
    [`/api/me/status`, "GET /api/me/status 401"],
    [`/API/ME/status`, "GET /api/me/status 401"],
    [`/api/platform/organizations/${ID}`, "GET /api/platform/organizations/* 401"],
    [`/api/platform/AUTH/me`, "GET /api/platform/auth/me 401"],
    [`/nope/${ID}`, "GET unmatched 404"],
  ])("%s", async (path, expected) => {
    expect(await labelFor(path)).toEqual([expected]);
  });

  // BUG (CAL-086, criterion 1): an error that leaves a mounted router is counted
  // after Express has dropped the mount path again, so the label is only the
  // pattern ("/billing-mode"). The crash guard already keeps the full one.
  it.fails("keeps the mount path when a route in a mounted router fails", async () => {
    answers["organization.findUnique"] = () => {
      throw new Error("db down");
    };
    try {
      expect(await labelFor("/api/me/billing-mode", "GET", tokenFor("u-x"))).toEqual(["GET /api/me/billing-mode 500"]);
    } finally {
      delete answers["organization.findUnique"];
    }
  });
});
