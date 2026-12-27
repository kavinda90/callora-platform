/**
 * CAL-210 — the timer for lost end-of-call reports: the main path only. The real
 * timer, result saving, opt-out checks and webhook on a fake database.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";

const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret";
  return { get: vi.fn(), post: vi.fn(), queue: vi.fn(async (..._a: unknown[]) => ({})), requests: [] as string[] };
});

vi.mock("@callora/shared", async () => ({
  ...(await (await import("./helpers/closedOrg")).sharedMock()),
  stopping: new AbortController().signal,
  trackWorker: () => undefined,
}));
vi.mock("../../../../shared/src/prisma/index.ts", async () => {
  const { db } = await import("./helpers/closedOrg");
  return { default: db.prisma, prisma: db.prisma };
});
vi.mock("axios", () => ({ default: { get: h.get, post: h.post, delete: vi.fn() } }));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "test-key" }));
vi.mock("../lib/queue.js", () => ({ callQueue: { add: h.queue }, redisConnection: {} }));

import { db, resetWorld, serve, LEAD_PHONE } from "./helpers/closedOrg";
import webhookRouter from "../routes/webhook.js";
import { askAfter, readLostCalls } from "../workers/lostReports.js";

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => a.use("/api/vapi", webhookRouter));
});
afterAll(() => app.close());

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const call = () => db.row("callLog", "cl-1");
const ended = (more: Record<string, unknown> = {}) => ({
  data: { status: "ended", durationSeconds: 30, cost: 0.1, transcript: "User: stop calling me", ...more },
});

beforeEach(() => {
  resetWorld();
  askAfter.clear();
  h.queue.mockClear();
  h.get.mockReset().mockResolvedValue(ended());
  db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS", duration: 0, summary: null, createdAt: ago(20 * MIN) });
});

describe("a lost report", () => {
  it("an opt-out found by the timer is saved with the result, and nobody is dialled", async () => {
    await readLostCalls();
    expect(db.row("lead", "lead-1")).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
    expect(db.table("dncEntry").map((r) => r.phoneE164)).toContain(LEAD_PHONE);
    expect(call()).toMatchObject({ status: "COMPLETED", duration: 30, vapiCostCents: 10, transcript: "User: stop calling me" });
    expect(h.queue).toHaveBeenCalledOnce();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("the report after the timer: the same costs, one job", async () => {
    await readLostCalls();
    await app.webhook({ type: "end-of-call-report", call: { id: "call-1" }, durationSeconds: 30, cost: 0.1, transcript: "User: stop calling me" });
    expect(call()).toMatchObject({ duration: 30, vapiCostCents: 10 });
    expect(new Set(h.queue.mock.calls.map((c) => (c[2] as { jobId: string }).jobId)).size).toBe(1);
  });

  it("the report while the timer reads: the timer changes nothing", async () => {
    h.get.mockImplementation(async () => {
      await app.webhook({ type: "end-of-call-report", call: { id: "call-1" }, durationSeconds: 77, transcript: "User: from the report" });
      return ended({ endedReason: "voicemail", transcript: "User: from the read" });
    });
    await readLostCalls();
    expect(call()).toMatchObject({ status: "COMPLETED", duration: 77, transcript: "User: from the report" });
    expect(h.queue).toHaveBeenCalledOnce();
  });

  it("a call that has just ended is left to its report, but an opt-out is saved", async () => {
    h.get.mockResolvedValue(ended({ endedAt: ago(MIN).toISOString() }));
    await readLostCalls();
    expect(db.row("lead", "lead-1")).toMatchObject({ doNotCall: true });
    expect(call()).toMatchObject({ status: "IN_PROGRESS" });
    expect(askAfter.size).toBe(0);
  });
});
