/** CAL-216 — replies nobody has read are queued again, once a day. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { queueUnreadReplies } from "../workers/unreadReplies.js";

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  add: vi.fn(async (..._args: unknown[]) => ({})),
  report: vi.fn(),
  stopping: new AbortController(),
}));
vi.mock("@callora/shared", () => ({
  prisma: {
    coldReply: { findMany: h.findMany },
    $executeRaw: async () => 0,
    $queryRaw: async () => [],
  },
  expireClaims: async () => undefined,
  reportError: h.report,
  stopping: h.stopping.signal,
}));
vi.mock("../lib/queue.js", () => ({ coldReplyQueue: { add: h.add }, emailAutomationQueue: {}, emailCampaignQueue: {} }));
vi.mock("../lib/marketingReset.js", () => ({ stopMarketingWhileOff: async () => undefined }));
vi.mock("../lib/pauseBlockedOrgs.js", () => ({ pauseEmailCampaign: vi.fn() }));

const NOW = new Date("2026-12-26T12:00:00Z");
const HOUR = 3_600_000;
beforeEach(() => {
  h.findMany.mockReset().mockResolvedValue([]);
  h.add.mockReset().mockResolvedValue({});
  h.report.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.useRealTimers());

describe("queueUnreadReplies", () => {
  it("asks for unhandled replies of 5 hours to 30 days", async () => {
    await queueUnreadReplies(NOW);
    expect(h.findMany.mock.lastCall![0].where).toEqual({
      handled: false,
      receivedAt: { gte: new Date(NOW.getTime() - 720 * HOUR), lte: new Date(NOW.getTime() - 5 * HOUR) },
    });
    expect(h.add).not.toHaveBeenCalled();
  });

  it("queues each under an id of the day, without a colon, and says nothing about being late", async () => {
    h.findMany.mockResolvedValue([{ id: "inbound:msg_1" }]);
    await queueUnreadReplies(NOW);
    expect(h.add.mock.calls).toEqual([["classify", { replyId: "inbound:msg_1" }, { jobId: "classify-inbound-msg_1-2026-12-26" }]]);
  });

  it("goes on in batches, to 10,000 at most", async () => {
    const batch = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));
    h.findMany.mockResolvedValueOnce(batch(500)).mockResolvedValueOnce(batch(3));
    await queueUnreadReplies(NOW);
    expect(h.findMany.mock.calls[1][0].where.id).toEqual({ gt: "r499" });
    expect(h.add).toHaveBeenCalledTimes(503);
    h.add.mockClear();
    h.findMany.mockResolvedValue(batch(500));
    await queueUnreadReplies(NOW);
    expect(h.add).toHaveBeenCalledTimes(10_000);
  });
});

it("runs a minute after the start and then daily; after a failure a minute later", async () => {
  vi.useFakeTimers({ now: NOW });
  h.findMany.mockRejectedValueOnce(new Error("away"));
  const { startEmailSweep } = await import("../workers/emailSweep.js");
  startEmailSweep();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([h.findMany.mock.calls.length, h.report.mock.calls.length]).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(h.findMany).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(23 * HOUR);
  expect(h.findMany).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(HOUR + 60_000);
  expect(h.findMany).toHaveBeenCalledTimes(3);
  h.stopping.abort();
  await vi.advanceTimersByTimeAsync(48 * HOUR);
  expect(h.findMany).toHaveBeenCalledTimes(3);
});
