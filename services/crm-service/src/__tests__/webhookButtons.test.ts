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
    req.user = { userId: "u", organizationId: req.headers["x-org"], role: req.headers["x-role"] };
    next();
  },
  requireRole: (role: string) => (req: any, res: any, next: () => void) =>
    req.user.role === role ? next() : res.status(403).json({ error: "forbidden" }),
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

const press = async (path: string, org = "org-a", role = "ADMIN") => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/${path}`, {
    method: "POST",
    headers: { "x-org": org, "x-role": role },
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

  it("Redis away, so that the queue never answers: 503 too", async () => {
    h.add.mockReturnValue(new Promise(() => undefined));
    expect((await press(path)).status).toBe(503);
  });

  it("not an admin: 403, nothing queued", async () => {
    expect((await press(path, "org-a", "AGENT")).status).toBe(403);
    expect(h.add).not.toHaveBeenCalled();
  });

  it.each([["switched off", { active: false }, 409], ["deleted", { deletedAt: new Date() }, 404]])(
    "a webhook that is %s: nothing queued",
    async (_label, data, status) => {
      await (prisma as any).tenantWebhook.updateMany({ where: { id: "w" }, data });
      expect((await press(path)).status).toBe(status);
      expect(added()).toEqual([]);
      expect(h.add).not.toHaveBeenCalled();
    }
  );

  it("another organisation's webhook: 404, nothing queued", async () => {
    expect((await press(path, "org-b")).status).toBe(404);
    expect(added()).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});

it("redeliver takes only a delivery of that webhook", async () => {
  db.seed("tenantWebhook", { id: "w-b", organizationId: "org-b", url: "https://b.test", secret: "s", active: true, deletedAt: null, events: [] });
  db.seed("webhookDelivery", { id: "theirs", webhookId: "w-b", organizationId: "org-b", event: "DEAL_WON", payload: { secret: 1 }, status: "SUCCESS" });
  expect((await press("w/deliveries/theirs/redeliver")).status).toBe(404);
  expect(h.add).not.toHaveBeenCalled();
});

it("a deleted webhook isn't listed or found, and gets no new secret (CAL-105)", async () => {
  const get = async (path: string) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks${path}`, {
      headers: { "x-org": "org-a", "x-role": "ADMIN" },
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const paths = ["/w", "/w/deliveries"];
  expect((await get("/")).body).toHaveLength(1);
  for (const path of paths) expect((await get(path)).status, path).toBe(200);

  db.reset();
  db.seed("tenantWebhook", { id: "w", organizationId: "org-a", url: "https://hook.test", secret: "s", active: false, deletedAt: new Date(), events: [] });
  expect((await get("/")).body).toEqual([]);
  for (const path of paths) expect((await get(path)).status, path).toBe(404);
  expect((await press("w/regenerate-secret")).status).toBe(404);
  expect(db.rows("tenantWebhook")[0].secret).toBe("s");
});

it("saving a webhook without a change works; another organisation's is 404 (CAL-248)", async () => {
  const save = async (org: string) =>
    (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/w`, {
      method: "PATCH",
      headers: { "x-org": org, "x-role": "ADMIN", "content-type": "application/json" },
      body: "{}",
    })).status;
  expect([await save("org-a"), await save("org-b")]).toEqual([200, 404]);
  expect(db.rows("tenantWebhook")[0]).toMatchObject({ url: "https://hook.test", active: true });
});
