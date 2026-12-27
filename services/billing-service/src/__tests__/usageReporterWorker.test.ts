/** CAL-110, CAL-116 — usage is sent to Stripe once, and for everybody. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Result = { ok: true; usageRecordId: string } | { ok: false; reason: string };
const h = vi.hoisted(() => ({
  redis: new Map<string, string>(),
  records: [] as Array<{ organizationId: string; periodStart: Date; vapiSpendCents: number; leadsScraped: number }>,
  numbers: [] as Array<{ id: string }>,
  report: vi.fn(),
  afterGet: vi.fn(),
  reportError: vi.fn(),
}));
vi.mock("@callora/shared", () => ({
  prisma: {
    usageRecord: {
      findMany: async ({ where }: { where: { periodStart: { gte: Date } } }) =>
        h.records.filter((r) => r.periodStart >= where.periodStart.gte),
    },
    organization: { findMany: async () => h.numbers },
  },
  reportError: h.reportError,
}));
vi.mock("../lib/queue.js", () => ({
  redisConnection: {
    get: async (key: string) => {
      const value = h.redis.get(key) ?? null;
      h.afterGet();
      return value;
    },
    set: async (key: string, value: string, ...flags: unknown[]) => {
      const old = h.redis.get(key) ?? null;
      if (!(flags.includes("XX") && old === null) && !(flags.includes("NX") && old !== null)) h.redis.set(key, value);
      return flags.includes("GET") ? old : "OK";
    },
    del: async (key: string) => void h.redis.delete(key),
    mget: async (...keys: string[]) => keys.map((key) => h.redis.get(key) ?? null),
    // What the script does; tried by hand on a real Redis.
    eval: async (_script: string, n: number, ...args: Array<string | number>) => {
      for (let i = 0; i < n; i++) {
        const key = String(args[i]);
        if (Number(args[n + i]) > Number(h.redis.get(key) ?? -1)) h.redis.set(key, String(args[n + i]));
      }
    },
  },
}));
vi.mock("../services/stripe.js", () => ({
  ALREADY_REPORTED: "already reported",
  NO_SUBSCRIPTION: "no subscription",
  NO_METER: "no meter",
  LOOKUP_FAILED: "lookup failed",
  reportUsage: h.report,
}));

import { usageReporterWorker } from "../workers/usageReporterWorker.js";

const DEC = new Date(2026, 11, 1);
const JAN = new Date(2027, 0, 1);
const usage = (organizationId: string, leadsScraped: number, periodStart = DEC) => ({
  organizationId, periodStart, vapiSpendCents: 0, leadsScraped,
});
const run = () => usageReporterWorker({} as never);
/** [organisation, quantity] of each report since the last call. */
const sent = () => h.report.mock.calls.splice(0).map((c) => [c[0], c[2]]);

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 26, 12) });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  h.redis.clear();
  h.records = [];
  h.numbers = [];
  h.reportError.mockReset();
  h.afterGet.mockReset();
  h.report.mockReset().mockResolvedValue({ ok: true, usageRecordId: "u" } satisfies Result);
  await run(); // the first round only starts the count
});
afterEach(() => vi.useRealTimers());

describe("usageReporterWorker", () => {
  it("sends only what is new, a new customer's first usage too", async () => {
    h.records = [usage("a", 5)];
    await run();
    await run();
    h.records = [usage("a", 8)];
    await run();
    expect(h.report.mock.calls.map((c) => c[3])).toEqual([`${DEC.toISOString()}:0`, `${DEC.toISOString()}:5`]);
    expect(sent()).toEqual([["a", 5], ["a", 3]]);
  });

  it("after Redis lost its data nothing is billed again", async () => {
    h.records = [usage("a", 50)];
    await run();
    sent();
    h.redis.clear();
    await run();
    expect(sent()).toEqual([]);
    h.records = [usage("a", 52)];
    await run();
    expect(sent()).toEqual([["a", 2]]);
  });

  it("Redis losing its data in the middle of a round bills nobody again", async () => {
    h.records = [usage("a", 50), usage("b", 50)];
    await run();
    sent();
    h.records = [usage("a", 51), usage("b", 51)];
    h.report.mockImplementationOnce(async () => {
      h.redis.clear();
      return { ok: true, usageRecordId: "u" };
    });
    await run();
    await run();
    expect(sent()).toEqual([["a", 1]]);
  });

  it("nor right after the time of the last round was read", async () => {
    h.records = [usage("a", 50), usage("b", 50)];
    await run();
    sent();
    h.afterGet.mockImplementationOnce(() => h.redis.clear());
    await run();
    await run();
    expect(sent()).toEqual([]);
  });

  it("the count and the time of the round are saved in one step", async () => {
    h.redis.clear();
    const { redisConnection } = await import("../lib/queue.js");
    const save = vi.spyOn(redisConnection, "eval");
    h.records = [usage("a", 50), usage("b", 50)];
    await run();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]).toContain("billing:usage:lastRound");
    save.mockRestore();
  });

  it("without an answer for a day, it isn't sent any more", async () => {
    h.records = [usage("a", 5)];
    h.report.mockResolvedValue({ ok: false, reason: "stripe error" });
    for (let hour = 0; hour < 30; hour++) {
      await run();
      vi.advanceTimersByTime(3_600_000);
    }
    expect(sent()).toHaveLength(23);
  });

  it("but a failed look-up sent nothing, so that usage is still billed", async () => {
    h.records = [usage("a", 5)];
    h.report.mockResolvedValue({ ok: false, reason: "lookup failed" });
    for (let hour = 0; hour < 30; hour++) {
      await run();
      vi.advanceTimersByTime(3_600_000);
    }
    expect(sent()).toHaveLength(30);
  });

  it("an older copy of Redis, or a day without a round, starts the count again", async () => {
    h.records = [usage("a", 5)];
    await run();
    const copy = new Map(h.redis);
    h.records = [usage("a", 9)];
    await run();
    sent();
    vi.advanceTimersByTime(23 * 3_600_000);
    h.redis.clear();
    copy.forEach((value, key) => h.redis.set(key, value));
    await run();
    expect(sent()).toEqual([]);
  });

  it("two rounds at once don't lower the saved total", async () => {
    h.records = [usage("a", 5)];
    h.report.mockImplementationOnce(async () => {
      h.records = [usage("a", 7)];
      await run();
      return { ok: false, reason: "already reported" };
    });
    await run();
    sent();
    await run();
    expect(sent()).toEqual([]);
  });

  it.each(["no subscription", "no meter"])("usage from before is not billed later: %s", async (reason) => {
    h.records = [usage("a", 40)];
    h.report.mockResolvedValueOnce({ ok: false, reason });
    await run();
    sent();
    h.records = [usage("a", 41)];
    await run();
    expect(sent()).toEqual([["a", 1]]);
  });

  it("a new month starts at 0, and the rest of the old one is sent", async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 30));
    h.redis.set("billing:usage:lastRound", String(Date.now()));
    h.records = [usage("a", 50)];
    await run();
    sent();
    vi.setSystemTime(new Date(2027, 0, 1, 0, 30));
    h.records = [usage("a", 53), usage("a", 4, JAN), usage("never-billed", 9)];
    await run();
    expect(sent()).toEqual([["a", 3], ["a", 4]]);
  });

  it("what Stripe has had already is not sent again", async () => {
    h.records = [usage("a", 5)];
    h.report.mockResolvedValueOnce({ ok: false, reason: "already reported" });
    await run();
    await run();
    expect(sent()).toHaveLength(1);
  });

  it("a refused report is sent again under the same key", async () => {
    h.records = [usage("a", 5)];
    h.report.mockResolvedValueOnce({ ok: false, reason: "stripe error" });
    await run();
    h.records = [usage("a", 6)];
    await run();
    expect(new Set(h.report.mock.calls.map((c) => c[3])).size).toBe(1);
    expect(sent()).toEqual([["a", 5], ["a", 6]]);
  });

  it("one organisation's error doesn't stop the others", async () => {
    h.records = [usage("a", 1), usage("b", 2)];
    h.numbers = [{ id: "c" }];
    h.report.mockRejectedValueOnce(new Error("away"));
    expect(await run()).toMatchObject({ failed: 1, reported: 2 });
    expect(sent()).toEqual([["a", 1], ["b", 2], ["c", 1]]);
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });
});
