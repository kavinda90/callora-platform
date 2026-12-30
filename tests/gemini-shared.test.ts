/**
 * CAL-174 — the shared check before a paid Gemini request. Real helper and real
 * `recordUsage` on a fake database; billing-service is a stubbed `fetch`. The
 * last part loads the io bundle, where billing is the same process.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { inspect } from "node:util";
import prisma from "../shared/src/prisma/index";
import {
  assertPlanLimitLeft,
  geminiTokens,
  refusalAnswer,
  reserveGemini,
  releaseSpend,
  reserveSpend,
  SpendCapCheckError,
  SpendCapRefusedError,
} from "../shared/src/quota/gemini";
import { QuotaExceededError, recordUsage } from "../shared/src/quota/index";
import { loadApp } from "./_helpers/load-app";
import { serve } from "./_helpers/crash-guard";
import type { FakeDb } from "./_helpers/fake-org-db";

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    NEXTAUTH_SECRET: "test-nextauth-secret-0123456789abcdef",
    VAPI_WEBHOOK_SECRET: "test-vapi-secret",
    DNC_HASH_PEPPER: "test-pepper",
    REDIS_URL: "redis://127.0.0.1:1",
  });
  delete process.env.SENTRY_DSN;
  return { lines: [] as unknown[], spendCap: vi.fn() };
});

vi.mock("../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<typeof import("./_helpers/fake-org-db")>("./_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../shared/src/observability/logger", () => {
  const log = (...a: unknown[]) => void h.lines.push(a);
  const logger = { info: log, warn: log, error: log, debug: log, child: () => logger };
  return { logger, withRequestId: () => logger };
});
// For the io bundle: no Redis, and a cap that the test decides.
vi.mock("bullmq", async () => {
  const { EventEmitter } = await import("node:events");
  class Queue extends EventEmitter {
    add = async () => ({ id: "job" });
    getRepeatableJobs = async () => [];
    removeRepeatableByKey = async () => true;
    close = async () => undefined;
  }
  class Worker extends Queue {}
  return { Queue, Worker, QueueEvents: Queue, Job: class {}, DelayedError: Error, UnrecoverableError: Error };
});
vi.mock("ioredis", async () => {
  const { EventEmitter } = await import("node:events");
  class Redis extends EventEmitter {
    ping = async () => "PONG";
    quit = async () => "OK";
    duplicate = () => new Redis();
  }
  return { Redis, default: Redis };
});
vi.mock("../services/billing-service/src/spendCap", () => ({
  assertSpendCap: h.spendCap,
  peekSpendCap: vi.fn(),
  SpendCapExceededError: class extends Error {},
}));

const db = prisma as unknown as FakeDb;
const billing = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const realFetch = globalThis.fetch;

const now = new Date();
const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);

function seedOrg(
  org: string,
  { limit = null as number | null, used = 0, places = null as number | null, scraped = 0, subscribed = true } = {}
) {
  db.seed("plan", { id: `plan-${org}`, maxGeminiTokensPerMonth: limit, maxPlacesPerMonth: places });
  if (subscribed) db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
  db.seed("usageRecord", {
    id: `usage-${org}`,
    organizationId: org,
    periodStart: monthStart,
    periodEnd: monthEnd,
    aiTokens: used,
    placesScraped: scraped,
  });
}
const usage = (org = "a") => db.row("usageRecord", `usage-${org}`)!;
const sent = () => billing.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(String(init.body)), init }));

beforeEach(() => {
  db.reset();
  h.lines.length = 0;
  billing.mockReset().mockImplementation(async () => new Response('{"ok":true}'));
  vi.stubGlobal("fetch", billing);
  vi.stubEnv("BILLING_SERVICE_URL", "http://billing.test");
  vi.stubEnv("INTERNAL_SERVICE_TOKEN", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the money", () => {
  it.each([
    [1, 1],
    [25, 1],
    [26, 2],
    [50, 2],
    [51, 3],
  ])("%i requests reserve %i cent", async (requests, cents) => {
    seedOrg("a");
    await reserveGemini("a", { requests });
    expect(sent().map((s) => s.body)).toEqual([{ orgId: "a", costCents: cents }]);
    expect(sent()[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([0, -1, 1.5, NaN])("%s requests or cents: refused, billing not asked", async (n) => {
    seedOrg("a");
    await expect(reserveGemini("a", { requests: n })).rejects.toBeInstanceOf(SpendCapCheckError);
    await expect(reserveSpend("a", n)).rejects.toBeInstanceOf(SpendCapCheckError);
    expect(billing).not.toHaveBeenCalled();
  });

  it("cap reached (402): refused", async () => {
    seedOrg("a");
    billing.mockResolvedValue(new Response("{}", { status: 402 }));
    await expect(reserveGemini("a")).rejects.toBeInstanceOf(SpendCapRefusedError);
  });

  it.each([201, 204])("billing answers %i: allowed", async (status) => {
    billing.mockResolvedValue(new Response(null, { status }));
    await expect(reserveSpend("a", 1)).resolves.toBeNull();
  });

  it.each([[{ ok: true, reserved: true }, true], [{ ok: true, reserved: false }, false], [{ ok: true }, false]])(
    "%j: can be given back is %s (CAL-307)", async (answer, can) => {
      const before = Date.now();
      billing.mockImplementation(async () => Response.json(answer));
      const reservedAt = await reserveSpend("a", 50, { action: "call" });
      expect(reservedAt !== null).toBe(can);
      if (can) expect(reservedAt!.getTime()).toBeGreaterThanOrEqual(before);
      billing.mockClear();
      await releaseSpend("a", 50, reservedAt);
      expect(sent().map(({ url, body }) => [url, body])).toEqual(
        can ? [["http://billing.test/internal/spend-cap/release", { orgId: "a", costCents: 50, reservedAt: reservedAt!.toISOString() }]] : []
      );
    });

  it.each([
    ["answers 500", async () => new Response("VENDOR-WORDS", { status: 500 })],
    ["doesn't answer", async () => Promise.reject(new TypeError("VENDOR-WORDS"))],
  ])("giving back when billing %s: tried once, never throws", async (_what, answer) => {
    billing.mockImplementation(answer);
    await releaseSpend("a", 50, new Date());
    expect(billing).toHaveBeenCalledTimes(1);
    expect(inspect(h.lines)).toContain("reservation not given back");
    expect(inspect(h.lines, { depth: 8 })).not.toContain("VENDOR-WORDS");
  });

  it.each([301, 400, 401, 404, 409, 500, 503])("billing answers %i: refused", async (status) => {
    seedOrg("a");
    billing.mockResolvedValue(new Response("VENDOR-WORDS", { status }));
    await expect(reserveGemini("a")).rejects.toBeInstanceOf(SpendCapCheckError);
    expect(h.lines).toEqual([[{ organizationId: "a", status }, expect.stringContaining("spend-cap check could not be completed")]]);
  });

  it("billing unreachable: refused, and the error's text isn't logged", async () => {
    seedOrg("a");
    billing.mockRejectedValue(new TypeError("fetch failed: VENDOR-WORDS"));
    await expect(reserveGemini("a")).rejects.toBeInstanceOf(SpendCapCheckError);
    expect(inspect(h.lines, { depth: 8 })).not.toContain("VENDOR-WORDS");
  });

  it("billing too slow: refused after the time given", async () => {
    seedOrg("a");
    billing.mockImplementation(
      (_url, init) => new Promise((_done, fail) => init.signal!.addEventListener("abort", () => fail(init.signal!.reason)))
    );
    const started = Date.now();
    await expect(reserveGemini("a", { timeoutMs: 50 })).rejects.toBeInstanceOf(SpendCapCheckError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("the billing address is read per request", async () => {
    await reserveSpend("a", 1);
    vi.stubEnv("BILLING_SERVICE_URL", "http://other.test");
    await reserveSpend("a", 1);
    vi.stubEnv("BILLING_SERVICE_URL", "");
    await reserveSpend("a", 1);
    expect(sent().map((s) => s.url)).toEqual(
      ["http://billing.test", "http://other.test", "http://billing-service:4006"].map((u) => `${u}/internal/spend-cap/check`)
    );
  });

  it("sends the internal token when there is one", async () => {
    await reserveSpend("a", 1);
    vi.stubEnv("INTERNAL_SERVICE_TOKEN", "test-internal");
    await reserveSpend("a", 1);
    expect(sent().map((s) => new Headers(s.init.headers).get("x-internal-token"))).toEqual([null, "test-internal"]);
  });
});

describe("the plan's limit", () => {
  it.each(["GEMINI_TOKEN", "PLACES"] as const)("%s: no subscription refuses", async (kind) => {
    seedOrg("a", { subscribed: false });
    await expect(assertPlanLimitLeft("a", kind)).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("no subscription: nothing reserved", async () => {
    seedOrg("a", { subscribed: false });
    await expect(reserveGemini("a")).rejects.toBeInstanceOf(QuotaExceededError);
    expect(billing).not.toHaveBeenCalled();
  });

  it("no limit on the plan passes, whatever was used", async () => {
    seedOrg("a", { used: 5_000_000, scraped: 5_000_000 });
    await expect(assertPlanLimitLeft("a", "GEMINI_TOKEN")).resolves.toBeUndefined();
    await expect(assertPlanLimitLeft("a", "PLACES")).resolves.toBeUndefined();
  });

  it.each([1000, 1001])("%i of 1000 tokens: refused, nothing reserved", async (used) => {
    seedOrg("a", { limit: 1000, used });
    await expect(reserveGemini("a")).rejects.toMatchObject({ kind: "GEMINI_TOKEN", current: used, limit: 1000 });
    expect(billing).not.toHaveBeenCalled();
  });

  it("each kind has its own limit and counter", async () => {
    seedOrg("a", { limit: 10, used: 9, places: 20, scraped: 20 });
    await expect(assertPlanLimitLeft("a", "GEMINI_TOKEN")).resolves.toBeUndefined();
    await expect(assertPlanLimitLeft("a", "PLACES")).rejects.toMatchObject({ kind: "PLACES", current: 20, limit: 20 });
  });

  it("last month's usage doesn't count", async () => {
    seedOrg("a", { limit: 10 });
    db.seed("usageRecord", {
      id: "usage-old",
      organizationId: "a",
      periodStart: new Date(now.getFullYear(), now.getMonth() - 1, 1),
      periodEnd: monthStart,
      aiTokens: 50,
    });
    await expect(assertPlanLimitLeft("a", "GEMINI_TOKEN")).resolves.toBeUndefined();
  });

  it("organisation B's used-up limit doesn't stop A, and A's usage goes to A", async () => {
    seedOrg("b", { limit: 10, used: 10 });
    seedOrg("a", { limit: 10 });
    const budget = await reserveGemini("a");
    await budget.next();
    await budget.record(4);
    expect([usage("a").aiTokens, usage("b").aiTokens]).toEqual([4, 10]);
    expect(sent().map((s) => s.body.orgId)).toEqual(["a"]);
  });

  it.each([
    ["subscription", "findUnique"],
    ["usageRecord", "findFirst"],
  ])("a failed %s.%s refuses, nothing reserved", async (model, op) => {
    seedOrg("a", { limit: 10 });
    db.failOnce(model, op);
    await expect(reserveGemini("a")).rejects.toThrow("database unavailable");
    expect(billing).not.toHaveBeenCalled();
  });
});

describe("the budget", () => {
  it("next() allows `requests` requests, also when asked at the same time", async () => {
    seedOrg("a");
    const budget = await reserveGemini("a", { requests: 3 });
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map(() => budget.next()));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    await expect(budget.next()).rejects.toBeInstanceOf(SpendCapCheckError);
    expect(billing).toHaveBeenCalledTimes(1);
  });

  it("next() stops once the limit is used up midway", async () => {
    seedOrg("a", { limit: 10 });
    const budget = await reserveGemini("a", { requests: 5 });
    await budget.next();
    await budget.record(10);
    await expect(budget.next()).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("next() refuses when the limit can't be read again", async () => {
    seedOrg("a", { limit: 10 });
    const budget = await reserveGemini("a", { requests: 2 });
    await budget.next();
    db.failOnce("subscription", "findUnique");
    await expect(budget.next()).rejects.toThrow("database unavailable");
  });

  it("record counts above the limit", async () => {
    seedOrg("a", { limit: 10, used: 9 });
    const budget = await reserveGemini("a");
    await budget.record(500.2);
    expect(usage().aiTokens).toBe(9 + 501);
  });

  it.each([0, -5, NaN])("record(%s) changes nothing", async (tokens) => {
    seedOrg("a", { used: 9 });
    const budget = await reserveGemini("a");
    await budget.record(tokens);
    expect(usage().aiTokens).toBe(9);
  });

  it("record never throws, and logs the organisation and the code only", async () => {
    seedOrg("a");
    const budget = await reserveGemini("a");
    db.failOnce("usageRecord", "update", Object.assign(new Error("QUERY-WORDS"), { code: "P2024" }));
    await expect(budget.record(5)).resolves.toBeUndefined();
    expect(h.lines).toEqual([[{ organizationId: "a", code: "P2024" }, expect.stringContaining("not recorded")]]);
  });
});

it("recordUsage counts places, and the other kinds as before", async () => {
  seedOrg("a");
  await recordUsage("a", "place", 7);
  await recordUsage("a", "aiToken", 3);
  await recordUsage("a", "lead", 2);
  await recordUsage("a", "call", 1);
  expect(usage()).toMatchObject({ placesScraped: 7, aiTokens: 3, leadsScraped: 2, callsMade: 1 });
});

describe("geminiTokens", () => {
  const result = (usageMetadata?: object, text: () => string = () => "12345678") => ({
    response: { usageMetadata, text },
  });

  it("takes Google's count", () => {
    expect(geminiTokens(result({ totalTokenCount: 12 }), "x".repeat(400))).toBe(12);
    expect(geminiTokens(result({ promptTokenCount: 3, candidatesTokenCount: 4 }), "x")).toBe(7);
  });

  it("otherwise counts characters / 4, of what was sent and answered", () => {
    expect(geminiTokens(result(), "x".repeat(8))).toBe(4);
    expect(geminiTokens({ embedding: { values: [] } }, "x".repeat(9))).toBe(3);
  });

  it("never throws, and counts at least 1", () => {
    const blocked = result(undefined, () => {
      throw new Error("blocked");
    });
    expect(geminiTokens(blocked, "x".repeat(8))).toBe(2);
    expect(geminiTokens(undefined, "")).toBe(1);
  });
});

it("refusalAnswer: 429 for a refusal, 503 for a check not completed, null otherwise", () => {
  expect(refusalAnswer(new QuotaExceededError("PLACES", 1, 1, 1))).toMatchObject({ status: 429, error: "quota_exceeded" });
  expect(refusalAnswer(new SpendCapRefusedError())).toMatchObject({ status: 429, error: "spend_cap_exceeded" });
  expect(refusalAnswer(new SpendCapCheckError())).toMatchObject({ status: 503, error: "spend_cap_check_failed" });
  expect(refusalAnswer(new Error("other"))).toBeNull();
});

describe("the io bundle", () => {
  const PORT = "4599";
  const cold = () => import("../services/notification-service/src/lib/coldEmailBilling");
  const signals = ["SIGTERM", "SIGINT", "unhandledRejection", "uncaughtException"] as const;
  const before = new Map(signals.map((s) => [s, process.listeners(s)]));

  async function load(billingUrl: string | undefined) {
    vi.resetModules();
    vi.stubEnv("PORT", PORT);
    vi.stubEnv("BILLING_SERVICE_URL", billingUrl as string);
    if (billingUrl === undefined) delete process.env.BILLING_SERVICE_URL;
    return loadApp("bundles/io/src/index.ts");
  }
  afterAll(() => {
    for (const signal of signals) {
      for (const l of process.listeners(signal)) {
        if (!before.get(signal)!.includes(l as never)) process.removeListener(signal, l as never);
      }
    }
  });

  it("points the spend-cap checks at itself, and leaves cold email's usage report where it was", { timeout: 30_000 }, async () => {
    await load(undefined);
    expect(process.env.BILLING_SERVICE_URL).toBe(`http://localhost:${PORT}`);

    await (await cold()).assertColdEmailSpendCap("a");
    await (await cold()).reportColdEmailSend("a");
    expect(sent().map((s) => s.url)).toEqual([
      `http://localhost:${PORT}/internal/spend-cap/check`,
      "http://billing-service:4006/internal/usage/report",
    ]);
  });

  it("keeps an address that is set", { timeout: 30_000 }, async () => {
    await load("http://set.test");
    expect(process.env.BILLING_SERVICE_URL).toBe("http://set.test");
  });

  it.each(["", "test-internal"])(
    "the check reaches billing through the bundle's /internal routes (token %j)",
    { timeout: 30_000 },
    async (token) => {
      vi.stubEnv("INTERNAL_SERVICE_TOKEN", token);
      const server = await serve(await load(undefined));
      vi.stubGlobal("fetch", realFetch);
      vi.stubEnv("BILLING_SERVICE_URL", `http://127.0.0.1:${server.port}`);
      h.spendCap.mockReset().mockResolvedValue({ ok: true });
      try {
        await reserveSpend("a", 1);
        expect(h.spendCap).toHaveBeenLastCalledWith("a", 1, undefined);
        // Or a trial's calls would use up its money for everything else (CAL-076).
        await reserveSpend("a", 50, { action: "call" });
        expect(h.spendCap).toHaveBeenLastCalledWith("a", 50, "call");
      } finally {
        await server.close();
      }
    }
  );
});
