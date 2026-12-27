/** CAL-110, CAL-116 — usage is sent to Stripe once, and for everybody. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type Result = { ok: true; usageRecordId: string } | { ok: false; reason: string };
const h = vi.hoisted(() => ({
  redis: new Map<string, string>(),
  records: [] as Array<{ organizationId: string; periodStart: Date; vapiSpendCents: number; leadsScraped: number }>,
  numbers: [] as Array<{ id: string }>,
  report: vi.fn(),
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
    get: async (key: string) => h.redis.get(key) ?? null,
    set: async (key: string, value: string) => void h.redis.set(key, value),
  },
}));
vi.mock("../services/stripe.js", () => ({ ALREADY_REPORTED: "already reported", reportUsage: h.report }));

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

  it("a new month starts at 0, and the rest of the old one is sent", async () => {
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
