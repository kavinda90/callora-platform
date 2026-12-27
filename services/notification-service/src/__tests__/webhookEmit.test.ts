/** CAL-037 part 7: email events reach each webhook of the organisation. Fake database and queue. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { JobsOptions } from "bullmq";
import { emitTenantEvent } from "../lib/webhookEmit.js";

const h = vi.hoisted(() => ({
  add: vi.fn(async (..._a: unknown[]) => undefined),
  find: vi.fn(async (_args: unknown) => [{ id: "w1" }, { id: "w2" }]),
  created: [] as Record<string, unknown>[],
  update: vi.fn(async (_args: unknown) => undefined),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {
    tenantWebhook: { findMany: h.find },
    webhookDelivery: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        h.created.push(data);
        return { id: `d${h.created.length}` };
      },
      update: h.update,
    },
  },
}));
vi.mock("../lib/queue.js", () => ({ tenantWebhookQueue: { add: h.add } }));

beforeEach(() => {
  vi.clearAllMocks();
  h.created.length = 0;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("emitTenantEvent", () => {
  it("queues one job per webhook, which BullMQ accepts", async () => {
    await expect(emitTenantEvent("org-a", "EMAIL_OPENED", { x: 1 })).resolves.toEqual({ delivered: 2 });
    expect(h.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: "org-a", active: true, events: { has: "EMAIL_OPENED" } } })
    );
    const options = h.add.mock.calls.map((c) => c[2] as JobsOptions);
    expect(options).toEqual([{ jobId: "delivery-d1" }, { jobId: "delivery-d2" }]);
    const { acceptedByBullMQ } = await vi.importActual<{ acceptedByBullMQ: (o: JobsOptions) => true }>(
      "../../../../tests/_helpers/bullmq-accepts"
    );
    for (const o of options) expect(acceptedByBullMQ(o)).toBe(true);
  });

  it("one that can't be queued becomes FAILED and the next still goes", async () => {
    h.add.mockRejectedValueOnce(new Error("redis down"));
    await expect(emitTenantEvent("org-a", "EMAIL_CLICKED", {})).resolves.toEqual({ delivered: 1 });
    expect(h.update.mock.calls).toEqual([
      [{ where: { id: "d1" }, data: { status: "FAILED", responseBody: "could not be queued" } }],
    ]);
    expect(h.add).toHaveBeenCalledTimes(2);
  });
});
