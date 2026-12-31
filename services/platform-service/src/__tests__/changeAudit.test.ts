/**
 * CAL-229, CAL-233: an operator's change is saved together with its audit row or not
 * at all. An action outside the database starts only once its row is saved. Real routes and session check on a fake database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma } from "@callora/shared";

vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
  process.env.NEXTAUTH_SECRET = "tenant-test-secret-tenant-test-secret";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
});
const jobs = vi.hoisted(() => ({ failed: true, breaks: false, done: [] as string[], cacheClears: 0 }));
vi.mock("../lib/redis.js", () => ({ redisConnection: {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(readonly name: string) {}
    getJob = async (id: string) => ({
      isFailed: async () => jobs.failed,
      retry: async () => {
        jobs.done.push(`retry ${this.name} ${id}`);
        if (jobs.breaks) throw new Error("internal text");
      },
      remove: async () => jobs.done.push(`remove ${this.name} ${id}`),
    });
  },
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  // Its type would leave tsc's rootDir.
  prisma: (await vi.importActual<{ fakeOrgDb(): unknown }>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  encryptSecret: (value: string) => `enc:${value}`,
  decryptSecret: (value: string) => value,
  clearSecretsCache: () => void jobs.cacheClears++,
}));

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
  snapshot(): Record<string, Row[]>;
  onRaw(fn: () => unknown): void;
};
const PLAN = { name: "Pro", stripePriceId: "price_1", monthlyCallQuota: 10, monthlyLeadQuota: 10, seatLimit: 1, priceCents: 900 };

/** Requests to other services, and what they answer. */
const upstream = { asked: [] as string[], status: 200 };
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
  if (!String(url).includes(".test/")) return realFetch(url, init);
  upstream.asked.push(new URL(String(url)).pathname);
  if (jobs.breaks) throw new Error("internal text");
  return new Response(JSON.stringify({ id: "n1", jobId: "j1" }), { status: upstream.status });
});

let server: Server;
let base = "";
beforeAll(async () => {
  const { default: unitEconomics } = await import("../routes/unitEconomics.js");
  const { default: plans } = await import("../routes/plans.js");
  const { default: dlq } = await import("../routes/dlq.js");
  const { default: impersonate } = await import("../routes/impersonate.js");
  const app = express();
  app.use(express.json());
  app.use("/plans", plans);
  app.use("/dlq", dlq);
  app.use("/impersonate", impersonate);
  for (const name of ["spendCap", "quotaCredit", "organizations", "risk", "secrets", "numbers", "provisioning", "emails"]) {
    app.use(`/${name}`, (await import(`../routes/${name}.ts`)).default);
  }
  app.use(unitEconomics);
  // Express 4 doesn't catch a rejected handler; production does it with a guard.
  process.on("unhandledRejection", ignore);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
const ignore = () => undefined;
afterAll(async () => {
  vi.unstubAllGlobals();
  process.off("unhandledRejection", ignore);
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  db.reset();
  jobs.failed = true;
  jobs.breaks = false;
  jobs.cacheClears = 0;
  jobs.done.length = 0;
  upstream.asked.length = 0;
  upstream.status = 200;
  db.onRaw(() => []);
  db.seed("platformUser", { id: "p1", email: "p@example.com", isSuperAdmin: true });
  db.seed("organization", { id: "a", name: "a" });
});

const send = (method: string, path: string, body: Row, signal?: AbortSignal) =>
  fetch(`${base}${path}`, {
    method,
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ id: "p1", email: "p@example.com" }, process.env.PLATFORM_JWT_SECRET!)}`,
    },
    body: JSON.stringify(body),
  });

it("a change of limits says who changed what for whom", async () => {
  expect((await send("PATCH", "/concurrency/a", { callConcurrency: 7 })).status).toBe(200);
  expect(db.rows("tenantConcurrency")).toMatchObject([{ organizationId: "a", callConcurrency: 7 }]);
  expect(db.rows("auditLog")).toMatchObject([
    { actorType: "PLATFORM", actorId: "p1", organizationId: "a", action: "concurrency_updated", metadata: { before: null, after: { callConcurrency: 7 } } },
  ]);
});

it.each([
  ["an unknown organisation", "/concurrency/nobody", { callConcurrency: 7 }, 404],
  ["nothing to change", "/concurrency/a", {}, 400],
  ["the email limit, which nothing applied", "/concurrency/a", { emailConcurrency: 7 }, 400],
  ["too many", "/concurrency/a", { callConcurrency: 51 }, 400],
])("%s: nothing is saved", async (_name, path, body, status) => {
  expect((await send("PATCH", path, body)).status).toBe(status);
  expect([...db.rows("tenantConcurrency"), ...db.rows("auditLog")]).toEqual([]);
});

it("a plan's monthly limits can be set, and a misspelt one is refused (CAL-261)", async () => {
  expect(await (await send("PUT", "/plans/PRO", { ...PLAN, maxEmailsPerMonth: 25_000 })).json()).toMatchObject({ maxEmailsPerMonth: 25_000 });
  expect((await send("PUT", "/plans/PRO", { ...PLAN, maxEmailPerMonth: 1 })).status).toBe(400);
});

it("a change of a plan keeps the values before and after", async () => {
  await send("PUT", "/plans/PRO", PLAN);
  expect((await send("PUT", "/plans/PRO", { ...PLAN, priceCents: 1900 })).status).toBe(200);
  expect(db.rows("auditLog").at(-1)).toMatchObject({
    actorId: "p1", action: "plan_updated", target: "PRO",
    metadata: { before: { priceCents: 900 }, after: { priceCents: 1900 } },
  });
});

it.each([
  ["PATCH", "/concurrency/a", { callConcurrency: 7 }, "tenantConcurrency"],
  ["PUT", "/plans/PRO", PLAN, "plan"],
])("%s %s: undone when the audit row can't be saved", async (method, path, body, model) => {
  db.failOnce("auditLog", "create");
  await send(method, path, body, AbortSignal.timeout(300)).catch(() => undefined);
  expect(db.rows(model)).toEqual([]);
});

it("a login as a customer is given only with its audit row", async () => {
  db.seed("user", { id: "u1", organizationId: "a", role: "ADMIN", email: "owner@a.test", name: "O", tokenVersion: 0 });
  const res = await send("POST", "/impersonate/a", {});
  expect(res.status).toBe(200);
  expect(await res.json()).toHaveProperty("accessToken");
  expect(db.rows("auditLog")).toMatchObject([{ action: "IMPERSONATE", actorId: "p1", organizationId: "a" }]);

  db.failOnce("auditLog", "create");
  const failed = await send("POST", "/impersonate/a", {}, AbortSignal.timeout(300)).then((r) => r.text(), () => "no answer");
  expect(failed).not.toContain("accessToken");
});

it("failed jobs: only of the queues on the page, and only while failed", async () => {
  for (const action of ["retry", "discard"]) {
    expect((await send("POST", `/dlq/email-campaigns/1/${action}`, {})).status).toBe(404);
    jobs.failed = false;
    expect((await send("POST", `/dlq/campaign-calls/1/${action}`, {})).status).toBe(409);
    jobs.failed = true;
  }
  expect(jobs.done).toEqual([]);
  expect((await send("POST", "/dlq/campaign-calls/1/retry", {})).status).toBe(200);
  expect(jobs.done).toEqual(["retry campaign-calls 1"]);
});

const MAIL = { template: "welcome", to: "x@a.test" };
const month = () => new Date(new Date().getFullYear(), new Date().getMonth(), 1);
const seedAll = (status = "ACTIVE") => {
  db.reset();
  db.onRaw(() => []);
  db.seed("platformUser", { id: "p1", email: "p@example.com", isSuperAdmin: true });
  db.seed("organization", { id: "a", name: "a", status, gdprDeletedAt: null });
  db.seed("plan", { id: "pro", tier: "PRO" });
  db.seed("subscription", { id: "s", organizationId: "a", planId: "free", status: "ACTIVE" });
  db.seed("usageRecord", { id: "u", organizationId: "a", periodStart: month(), callsMade: 10 });
  db.seed("platformSecret", { id: "k", key: "STRIPE_SECRET_KEY", valueEncrypted: "old" });
  db.seed("tenantProvisioning", { id: "t", organizationId: "a", status: "FAILED" });
};

type Run = (run: (tx: Row) => unknown) => Promise<unknown>;

describe("a change in the database", () => {
  it.each<[string, string, Row, string, string?]>([
    ["PATCH", "/spendCap/a", { dailyCapCents: 500 }, "spend_cap_updated"],
    ["POST", "/quotaCredit/a", { kind: "VAPI_CALL", units: 4, reason: "r" }, "QUOTA_CREDIT"],
    ["PATCH", "/organizations/a/status", { status: "SUSPENDED", reason: "r" }, "org.status.change"],
    ["PATCH", "/organizations/a/plan", { planId: "pro" }, "org.plan.change"],
    ["POST", "/risk/unsuspend/a", {}, "manual_unsuspend_anomaly", "SUSPENDED"],
    ["PUT", "/secrets/STRIPE_SECRET_KEY", { value: "new" }, "secret_updated"],
    ["DELETE", "/secrets/STRIPE_SECRET_KEY", {}, "secret_deleted"],
  ])("%s %s: with its row, or not at all", async (method, path, body, action, status) => {
    seedAll(status);
    const before = structuredClone(db.snapshot());
    db.failOnce("auditLog", "create");
    await send(method, path, body, AbortSignal.timeout(300)).catch(() => undefined);
    expect(db.snapshot()).toEqual(before);
    // The commit itself fails: the row goes too.
    const commit = prisma.$transaction.bind(prisma) as unknown as Run;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: (tx: Row) => unknown) =>
      commit(async (tx) => {
        await run(tx);
        throw new Error("commit failed");
      })) as never);
    await send(method, path, body, AbortSignal.timeout(300)).catch(() => undefined);
    expect(db.snapshot()).toEqual(before);
    expect(jobs.cacheClears).toBe(0);

    expect((await send(method, path, body)).status).toBe(200);
    expect(db.rows("auditLog")).toMatchObject([{ action, actorType: "PLATFORM", actorId: "p1" }]);
    expect(db.snapshot()).not.toEqual({ ...before, auditLog: db.rows("auditLog") });
    expect(JSON.stringify(db.rows("auditLog"))).not.toMatch(/enc:|"new"/);
    expect(jobs.cacheClears).toBe(path.startsWith("/secrets") ? 1 : 0);
  });

  it("a credit takes off what was used, never below zero", async () => {
    seedAll();
    const commit = prisma.$transaction.bind(prisma) as unknown as Run;
    let first: Row | undefined;
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(((run: (tx: Row) => unknown) =>
      commit((tx) => {
        const usage = tx.usageRecord as { upsert(a: Row): unknown; update(a: Row): unknown };
        const upsert = (args: Row) => ((first = args), usage.upsert(args));
        return run({ auditLog: tx.auditLog, usageRecord: { upsert, update: (args: Row) => usage.update(args) } });
      })) as never);
    const res = await send("POST", "/quotaCredit/a", { kind: "VAPI_CALL", units: 40, reason: "r" });
    expect(await res.json()).toMatchObject({ before: 10, after: 0, applied: 10 });
    expect(db.rows("usageRecord")).toMatchObject([{ callsMade: 0 }]);
    // This write locks the row; an empty update wouldn't.
    expect(first?.update).toEqual({ callsMade: { increment: 0 } });
  });
});

describe("an action outside the database", () => {
  const done = () => [...upstream.asked, ...jobs.done];

  it.each<[string, Row, string]>([
    ["/numbers/pool", { areaCode: "415" }, "pool_number_added"],
    ["/numbers/pool/n1/rotate", {}, "pool_number_rotate_queued"],
    ["/provisioning/a/retry", {}, "PROVISIONING_RETRIED"],
    ["/emails/send", MAIL, "EMAIL_SEND"],
    ["/dlq/campaign-calls/1/retry", {}, "DLQ_RETRY"],
    ["/dlq/campaign-calls/1/discard", {}, "DLQ_DISCARD"],
  ])("%s starts only with its row, which then says how it ended", async (path, body, action) => {
    seedAll();
    db.failOnce("auditLog", "create");
    await send("POST", path, body, AbortSignal.timeout(300)).catch(() => undefined);
    expect(done()).toEqual([]);

    expect((await send("POST", path, body)).status).toBeLessThan(300);
    expect(done()).toHaveLength(1);
    expect(db.rows("auditLog")).toMatchObject([{ action, actorId: "p1", metadata: { ok: true } }]);

    // Done, but the outcome can't be saved: the answer is still that it was done.
    db.failOnce("auditLog", "update");
    expect((await send("POST", path, body)).status).toBeLessThan(300);
    expect((db.rows("auditLog")[1].metadata as Row | undefined)?.ok).toBeUndefined();
  });

  it.each([["/numbers/pool", {}], ["/provisioning/a/retry", {}], ["/emails/send", MAIL], ["/dlq/campaign-calls/1/retry", {}]])(
    "%s: without an answer the row claims no outcome, and the operator sees no internal text",
    async (path, body) => {
      seedAll();
      jobs.breaks = true;
      const res = await send("POST", path, body);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain("internal text");
      expect(db.rows("auditLog")[0].metadata ?? {}).not.toHaveProperty("ok");
    },
  );

  it("an email links to our app only, and the row says where (CAL-166)", async () => {
    seedAll();
    vi.stubEnv("TENANT_APP_ORIGIN", "https://app.test");
    try {
      const email = (data: unknown) => send("POST", "/emails/send", { ...MAIL, data });
      expect((await email({ name: "Kim", billingUrl: "https://app.test/billing?token=SECRET" })).status).toBe(200);
      expect(db.rows("auditLog")).toMatchObject([{ metadata: { links: ["/billing"] } }]);
      expect(JSON.stringify(db.rows("auditLog"))).not.toContain("SECRET");

      for (const data of [
        { billingUrl: "https://other.test/billing" }, { billingUrl: "https://app.test.other.test/" },
        { billingUrl: "https://app.test@other.test/" }, { billingUrl: "http://app.test/" }, { billingUrl: "//other.test" },
        { billingUrl: "/billing" }, { billingUrl: "javascript:alert(1)" }, { billingUrl: 5 }, { billingUrl: ["https://other.test/"] },
        { name: "Kim, see https://other.test" }, { name: "www.other.test" }, { insights: [{ title: "x", body: "http://other.test" }] },
        { billingUrl: 'https://app.test/"x' }, { billingUrl: "https://app.test/a b" }, { billingUrl: "https://app.test\\@other.test/" },
        { billingUrl: "https://app.test/api/x" }, { billingUrl: "https://app.test/%61pi/x" }, { billingUrl: "https://app.test//api/x" },
        { name: "other.test/pay" }, { name: "//other.test" }, { name: "https:/other.test" }, { name: "mailto:x@other.test" },
      ]) {
        const res = await email(data);
        expect([data, res.status]).toEqual([data, 400]);
      }
      expect(done()).toHaveLength(1);
      expect(db.rows("auditLog")).toHaveLength(1);
      // Names and texts as people write them.
      for (const name of ["Dr. J. Smith", "acme.io", "9 a.m./5 p.m.", "Smith/Jones Inc."]) {
        expect((await email({ name, billingUrl: "https://app.test/" })).status).toBe(200);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a refusal by the other service is recorded too", async () => {
    seedAll();
    upstream.status = 409;
    expect((await send("POST", "/numbers/pool", {})).status).toBe(409);
    expect(db.rows("auditLog")).toMatchObject([{ metadata: { ok: false, upstreamStatus: 409 } }]);
  });
});

it("setting one spending limit leaves the other at the plan's standard; -1 goes back to it (CAL-315)", async () => {
  const caps = () => db.rows("spendCap").map((r) => [r.dailyCapCents, r.monthlyCapCents]);
  seedAll();
  expect((await send("PATCH", "/spendCap/a", { dailyCapCents: 500 })).status).toBe(200);
  expect(caps()).toEqual([[500, -1]]);
  expect((await send("PATCH", "/spendCap/a", { dailyCapCents: -1 })).status).toBe(200);
  expect(caps()).toEqual([[-1, -1]]);
  expect((await send("PATCH", "/spendCap/a", { monthlyCapCents: -2 })).status).toBe(400);
});
