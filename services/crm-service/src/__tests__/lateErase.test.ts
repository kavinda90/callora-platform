/**
 * CAL-106 — the daily second erase: its schedule, and that one failing
 * organisation doesn't stop the others. The erase itself is checked on a real
 * Postgres (tests/integration/org-deletion.check.mjs).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  jobs: [] as unknown[][],
  workers: new Map<string, (job: unknown) => Promise<unknown>>(),
  findMany: vi.fn(),
  transaction: vi.fn(),
  reportError: vi.fn(),
  queueFails: false,
}));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor(readonly name: string) {}
    async add(...args: unknown[]) {
      if (h.queueFails) throw new Error("redis away");
      h.jobs.push([this.name, ...args]);
    }
  },
  Worker: class {
    constructor(name: string, run: (job: unknown) => Promise<unknown>) {
      h.workers.set(name, run);
    }
    on() {}
  },
}));
vi.mock("ioredis", () => ({ Redis: class { on() {} } }));
vi.mock("@callora/shared", () => ({
  prisma: {},
  rawPrisma: { auditLog: { findMany: h.findMany }, $transaction: h.transaction },
  reportError: h.reportError,
  watchWorker: vi.fn(),
}));

const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  h.jobs.length = 0;
  h.queueFails = false;
  h.transaction.mockReset().mockResolvedValue(true);
});
const run = () => h.workers.get("gdpr-late-erase")!({});

describe("the daily second erase", () => {
  it("is scheduled once a day", async () => {
    await import("../workers/index.js");
    expect(h.jobs).toEqual([
      ["gdpr-late-erase", "eraseLateRows", {}, { repeat: { pattern: "45 4 * * *" }, jobId: "gdpr-late-erase-daily" }],
    ]);
  });

  it("a schedule that can't be stored is reported and doesn't stop the service", async () => {
    h.queueFails = true;
    await import("../workers/index.js");
    await vi.waitFor(() => expect(h.reportError).toHaveBeenCalledWith("startup", "crm-service", expect.any(Error)));
  });

  it("looks at completed deletions of the last 30 days", async () => {
    await import("../workers/index.js");
    h.findMany.mockResolvedValue([{ organizationId: "a" }, { organizationId: "b" }]);
    expect(await run()).toEqual({ organizations: 2 });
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
});
