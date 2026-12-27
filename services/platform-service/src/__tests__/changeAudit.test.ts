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
});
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
  const app = express();
  app.use(express.json());
  app.use("/plans", plans);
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
    { actorType: "PLATFORM", actorId: "p1", organizationId: "a", action: "concurrency_updated", metadata: { callConcurrency: 7 } },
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
