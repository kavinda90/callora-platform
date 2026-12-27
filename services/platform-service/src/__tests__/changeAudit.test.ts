/**
 * CAL-229: a change of a customer's limits, or of a plan, is saved together with
 * its audit row or not at all. Real routes and session check on a fake database.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { prisma } from "@callora/shared";

vi.hoisted(() => {
  process.env.PLATFORM_JWT_SECRET = "platform-test-secret-platform-test-secret";
  process.env.NEXTAUTH_SECRET = "tenant-test-secret-tenant-test-secret";
});
const jobs = vi.hoisted(() => ({ failed: true, done: [] as string[] }));
vi.mock("../lib/redis.js", () => ({ redisConnection: {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(readonly name: string) {}
    getJob = async (id: string) => ({
      isFailed: async () => jobs.failed,
      retry: async () => jobs.done.push(`retry ${this.name} ${id}`),
      remove: async () => jobs.done.push(`remove ${this.name} ${id}`),
    });
  },
}));
vi.mock("@callora/shared", async () => ({
  // Its type would leave tsc's rootDir.
  prisma: (await vi.importActual<{ fakeOrgDb(): unknown }>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));

type Row = Record<string, unknown>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  failOnce(model: string, op: string): void;
};
const PLAN = { name: "Pro", stripePriceId: "price_1", monthlyCallQuota: 10, monthlyLeadQuota: 10, seatLimit: 1, priceCents: 900 };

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
  app.use(unitEconomics);
  // Express 4 doesn't catch a rejected handler; production does it with a guard.
  process.on("unhandledRejection", ignore);
  await new Promise<void>((ok) => (server = app.listen(0, "127.0.0.1", ok)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
const ignore = () => undefined;
afterAll(async () => {
  process.off("unhandledRejection", ignore);
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});
beforeEach(() => {
  db.reset();
  jobs.failed = true;
  jobs.done.length = 0;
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
  expect(db.rows("tenantConcurrency")).toMatchObject([{ organizationId: "a", callConcurrency: 7, emailConcurrency: 5 }]);
  expect(db.rows("auditLog")).toMatchObject([
    { actorType: "PLATFORM", actorId: "p1", organizationId: "a", action: "concurrency_updated", metadata: { before: null, after: { callConcurrency: 7 } } },
  ]);
});

it.each([
  ["an unknown organisation", "/concurrency/nobody", { callConcurrency: 7 }, 404],
  ["nothing to change", "/concurrency/a", {}, 400],
  ["too many", "/concurrency/a", { callConcurrency: 51 }, 400],
])("%s: nothing is saved", async (_name, path, body, status) => {
  expect((await send("PATCH", path, body)).status).toBe(status);
  expect([...db.rows("tenantConcurrency"), ...db.rows("auditLog")]).toEqual([]);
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
