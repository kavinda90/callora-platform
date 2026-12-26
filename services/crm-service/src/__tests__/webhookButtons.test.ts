/**
 * CAL-037 part 6: "test" and "redeliver" queue a job that BullMQ accepts, for the
 * caller's own webhook only. Real routes, fake database and queue.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { JobsOptions } from "bullmq";
import { prisma } from "@callora/shared";
import router from "../routes/webhooks.js";

type Row = Record<string, unknown>;
interface Db {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
}

const h = vi.hoisted(() => ({ add: vi.fn(async (..._a: unknown[]) => undefined), audit: vi.fn(async () => undefined) }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<{ fakeOrgDb: () => Db }>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../lib/queue.js", () => ({ tenantWebhookQueue: { add: h.add } }));
vi.mock("../lib/audit.js", () => ({ writeAuditLog: h.audit }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const db = prisma as unknown as Db;
let server: Server;
beforeAll(async () => {
  server = express().use(express.json()).use("/webhooks", router).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
});
afterAll(() => void server.close());

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.reset();
  h.add.mockReset().mockResolvedValue(undefined);
  h.audit.mockClear();
  db.seed("tenantWebhook", { id: "w", organizationId: "org-a", url: "https://hook.test", secret: "s", active: true, deletedAt: null, events: ["DEAL_WON"] });
  db.seed("webhookDelivery", { id: "old", webhookId: "w", organizationId: "org-a", event: "DEAL_WON", payload: { a: 1 }, status: "FAILED" });
});

const press = async (path: string, org = "org-a") => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/${path}`, {
    method: "POST",
    headers: { "x-org": org },
  });
  return { status: res.status, body: (await res.json()) as Row };
};
const added = () => db.rows("webhookDelivery").filter((d) => d.id !== "old");

describe.each([["test", "w/test"], ["redeliver", "w/deliveries/old/redeliver"]])("%s", (_name, path) => {
  it("queues one job that BullMQ accepts", async () => {
    expect((await press(path)).status).toBe(202);
    const [row] = added();
    expect(h.add.mock.calls).toEqual([["deliver", { deliveryId: row.id }, { jobId: `delivery-${row.id}` }]]);
    const { acceptedByBullMQ } = await vi.importActual<{ acceptedByBullMQ: (o: JobsOptions) => true }>(
      "../../../../tests/_helpers/bullmq-accepts"
    );
    expect(acceptedByBullMQ(h.add.mock.calls[0][2] as JobsOptions)).toBe(true);
  });

  it("the queue is down: 503, the delivery says so, no audit row", async () => {
    h.add.mockRejectedValue(new Error("redis at 10.0.0.1 is down"));
    const res = await press(path);
    expect(res).toEqual({ status: 503, body: { error: "not_queued", explanation: expect.any(String) } });
    expect(added()).toEqual([expect.objectContaining({ status: "FAILED", responseBody: "could not be queued" })]);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("another organisation's webhook: 404, nothing queued", async () => {
    expect((await press(path, "org-b")).status).toBe(404);
    expect(added()).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});
