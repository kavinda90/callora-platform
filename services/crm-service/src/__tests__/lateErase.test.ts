/**
 * CAL-106 — the daily second erase: its schedule, and that one failing
 * organisation doesn't stop the others. The erase itself is checked on a real
 * Postgres (tests/integration/org-deletion.check.mjs).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { watchWorker } from "@callora/shared";

const h = vi.hoisted(() => ({
  jobs: [] as unknown[][],
  workers: new Map<string, (job: unknown) => Promise<unknown>>(),
  queueOptions: new Map<string, any>(),
  workerOptions: new Map<string, any>(),
  findMany: vi.fn(),
  transaction: vi.fn(),
  reportError: vi.fn(),
  queueFails: false,
  eraseExpired: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(readonly name: string, options: unknown) {
      h.queueOptions.set(name, options);
    }
    async add(...args: unknown[]) {
      if (h.queueFails) throw new Error("redis away");
      h.jobs.push([this.name, ...args]);
    }
  },
  Worker: class {
    constructor(readonly name: string, run: (job: unknown) => Promise<unknown>, options: unknown) {
      h.workers.set(name, run);
      h.workerOptions.set(name, options);
    }
    on() {}
  },
}));
vi.mock("ioredis", () => ({ Redis: class { on() {} } }));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: {},
  rawPrisma: { auditLog: { findMany: h.findMany }, $transaction: h.transaction },
  reportError: h.reportError,
  watchWorker: vi.fn(),
}));

// Tested in retention.test.ts.
vi.mock("../services/retention.js", () => ({ eraseExpired: h.eraseExpired }));

const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  h.jobs.length = 0;
  h.queueFails = false;
  h.eraseExpired.mockReset().mockResolvedValue(0);
  h.transaction.mockReset().mockResolvedValue(true);
  h.fetch.mockReset().mockImplementation(async () => Response.json({ cancelled: true }));
  vi.stubGlobal("fetch", h.fetch);
});
const run = () => h.workers.get("gdpr-late-erase")!({});

describe("the daily second erase", () => {
  it("is scheduled once a day", async () => {
    await import("../workers/index.js");
    expect(h.jobs).toEqual([
      ["gdpr-late-erase", "eraseLateRows", {}, { repeat: { pattern: "45 4 * * *", tz: "UTC" }, jobId: "gdpr-late-erase-daily" }],
    ]);
  });

  it("is tried again, may take five minutes, and its failures are reported", async () => {
    await import("../workers/index.js");
    expect(h.queueOptions.get("gdpr-late-erase").defaultJobOptions.attempts).toBe(3);
    expect(h.workerOptions.get("gdpr-late-erase").lockDuration).toBe(300_000);
    expect(watchWorker).toHaveBeenCalledWith(expect.objectContaining({ name: "gdpr-late-erase" }), "crm-service");
  });

  it("a schedule that can't be stored is reported and doesn't stop the service", async () => {
    h.queueFails = true;
    await import("../workers/index.js");
    await vi.waitFor(() => expect(h.reportError).toHaveBeenCalledWith("startup", "crm-service", expect.any(Error)));
  });

  it("looks at completed deletions of the last 30 days", async () => {
    await import("../workers/index.js");
    h.findMany.mockResolvedValue([{ organizationId: "a" }, { organizationId: "b" }]);
    expect(await run()).toEqual({ expired: 0, organizations: 2 });
    const { where, distinct } = h.findMany.mock.calls[0][0];
    expect(where.action).toBe("GDPR_DELETE");
    expect(Date.now() - where.createdAt.gte.getTime()).toBeCloseTo(30 * 86_400_000, -4);
    expect(distinct).toEqual(["organizationId"]);
    expect(h.transaction).toHaveBeenCalledTimes(2);
  });

  it("one that fails: the others are still erased, and the job fails, to be tried again", async () => {
    await import("../workers/index.js");
    h.findMany.mockResolvedValue([{ organizationId: "a" }, { organizationId: null }, { organizationId: "b" }]);
    h.transaction.mockRejectedValueOnce(new Error("SECRET row text"));
    await expect(run()).rejects.toThrow("late erase failed for 1 of 3");
    expect(h.transaction).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain("SECRET");
  });

  it("asks billing again for cards saved since, but only for a deletion that is still in force (CAL-291)", async () => {
    await import("../workers/index.js");
    h.findMany.mockResolvedValue([{ organizationId: "called-off" }, { organizationId: "a" }, { organizationId: "b" }]);
    h.transaction.mockResolvedValueOnce(false);
    h.fetch.mockResolvedValueOnce(Response.json({ error: "cancel_failed" }, { status: 502 }));
    await expect(run()).rejects.toThrow("late erase failed for 1 of 3");
    expect(h.fetch.mock.calls.map(([url, init]) => [new URL(url).pathname, JSON.parse(init.body).orgId])).toEqual([
      ["/internal/deletion/cancel-subscription", "a"], ["/internal/deletion/cancel-subscription", "b"],
    ]);
  });

  it("runs whole even if the expired records fail, and the other way round", async () => {
    await import("../workers/index.js");
    h.findMany.mockResolvedValue([{ organizationId: "a" }]);
    h.eraseExpired.mockRejectedValueOnce(new Error("expired failed"));
    await expect(run()).rejects.toThrow("expired failed");
    expect(h.transaction).toHaveBeenCalledTimes(1);
    h.transaction.mockRejectedValueOnce(new Error("x"));
    await expect(run()).rejects.toThrow("late erase failed");
    expect(h.eraseExpired).toHaveBeenCalledTimes(2);
  });
});
