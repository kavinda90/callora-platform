/**
 * CAL-067 — campaign-service, through its real createApp: the org-wide coaching
 * request and the follow-up run answer instead of crashing or hanging.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.LEAD_SERVICE_URL = "http://lead.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  return {
    logLines: [] as string[],
    gemini: vi.fn(),
    upsertDigest: vi.fn(),
    findCampaign: vi.fn(),
    findLeads: vi.fn(),
    updateLead: vi.fn(),
    outgoing: [] as string[],
  };
});

vi.mock("../../../../shared/src/observability/logger", async () => {
  const { default: pino } = await import("pino");
  const logger = pino({ base: undefined }, { write: (line: string) => void h.logLines.push(line) });
  return { logger, withRequestId: () => logger };
});
vi.mock("@callora/shared", async () => {
  const anything = async () => null;
  const call = {
    id: "call-1",
    status: "COMPLETED",
    duration: 60,
    transcript: "hello",
    lead: { status: "QUALIFIED", contact: { deals: [] } },
  };
  const coaching = {
    coachingDigest: { findFirst: async () => null, upsert: h.upsertDigest, update: anything },
    coachingInsight: { deleteMany: anything, create: anything },
  };
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    getSecret: async () => "test-key",
    prisma: {
      user: {
        findUnique: async () => ({
          tokenVersion: 0,
          organizationId: "org-a",
          role: "ADMIN",
          emailVerified: true,
          organization: { status: "ACTIVE" },
        }),
      },
      organization: { updateMany: anything },
      blacklist: { findMany: async () => [] },
      callWindowConfig: { findUnique: anything, create: anything },
      calendarBooking: { findMany: async () => [] },
      callLog: { findMany: async () => Array.from({ length: 10 }, () => call) },
      ...coaching,
      $transaction: async (run: (tx: object) => unknown) => run(coaching),
      $queryRaw: async () => [],
      campaign: { findUnique: h.findCampaign, findFirst: async () => ({ status: "COMPLETED" }) },
      lead: { findMany: h.findLeads, updateMany: h.updateLead },
    },
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("bullmq", () => ({ Queue: class {}, Worker: class {}, DelayedError: class extends Error {} }));
// Open, whatever the time is when this runs.
vi.mock("../lib/callWindow.js", async (original) => ({
  ...(await original<object>()),
  isWithinAllowedWindow: () => true,
}));
vi.mock("ioredis", () => {
  class Redis {
    on() {
      return this;
    }
  }
  return { Redis, default: Redis };
});

import { createApp } from "../app.js";

const FAILED = '{"error":"Internal server error"}';
const realFetch = globalThis.fetch;
let port = 0;
let close: () => void;
let startStatus: number[] = [];

beforeAll(async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  close = () => {
    server.closeAllConnections();
    server.close();
  };
  // Calls between services are recorded and answered here.
  vi.stubGlobal("fetch", async (url: string) => {
    h.outgoing.push(url);
    if (url.endsWith("/internal/call")) {
      const status = startStatus.shift() ?? 200;
      return { ok: status === 200, status, json: async () => ({ vapiCallId: "vapi-1" }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: "NO_ANSWER" }) };
  });
});
afterAll(() => {
  close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  h.logLines.length = 0;
  h.outgoing.length = 0;
  startStatus = [];
  h.gemini.mockReset().mockResolvedValue({
    response: {
      text: () => JSON.stringify({ headline: "h", summary: "s", insights: [{ kind: "ACTION_ITEM", title: "t", body: "b" }] }),
    },
  });
  // Prisma rejects a null userId in this unique key; so does this fake.
  h.upsertDigest.mockReset().mockImplementation(async (args: { create: { userId: string | null } }) => {
    if (args.create.userId === null) throw new Error("MARKER Argument `userId` must not be null");
    return { id: "digest-1" };
  });
  h.findCampaign.mockReset().mockImplementation(async ({ where }: { where: { id: string; organizationId: string } }) =>
    where.id === "camp-a" && where.organizationId === "org-a" ? { id: "camp-a", organization: {} } : null
  );
  h.findLeads.mockReset().mockResolvedValue([]).mockResolvedValueOnce(
    ["lead-1", "lead-2"].map((id) => ({ id, organizationId: "org-a", phone: "+15550100", status: "PENDING_RETRY", callAttempts: 1 }))
  );
  h.updateLead.mockReset().mockResolvedValue({});
});

async function post(path: string, body: unknown, organizationId = "org-a") {
  const token = jwt.sign(
    { userId: "user-a", organizationId, email: "a@acme.test", role: "ADMIN", tokenVersion: 0 },
    process.env.NEXTAUTH_SECRET!
  );
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
  return { status: res.status, body: await res.text() };
}

describe("POST /api/coaching/generate", () => {
  it.each([
    ["{}", {}],
    ['{"userId": null}', { userId: null }],
  ])("answers 500 for %s with no email and no Gemini call, and keeps serving", async (_label, body) => {
    expect(await post("/api/coaching/generate", body)).toEqual({ status: 500, body: FAILED });

    expect(h.upsertDigest).toHaveBeenCalledTimes(1);
    expect(h.gemini).not.toHaveBeenCalled();
    expect(h.outgoing).toEqual([]);
    expect(h.logLines).toHaveLength(1);
    expect(h.logLines[0]).not.toContain("MARKER");

    const perUser = await post("/api/coaching/generate", { userId: "user-a" });
    expect(perUser.status).toBe(200);
    expect(JSON.parse(perUser.body)).toEqual({ digestId: "digest-1", status: "READY" });
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(h.outgoing).toEqual([]);
  });
});

describe("POST /api/campaigns/:id/followups", () => {
  it("answers with the number of calls started, and writes no result", async () => {
    const res = await post("/api/campaigns/camp-a/followups", {});
    expect(res).toEqual({ status: 200, body: '{"success":true,"processed":2,"outsideHours":0,"notCalled":0,"stopped":null,"running":false}' });
    expect(h.updateLead).not.toHaveBeenCalled();
  });

  it("does not count a lead whose call could not be started", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
    startStatus = [500, 200];
    const res = await post("/api/campaigns/camp-a/followups", {});
    expect(res).toEqual({ status: 200, body: '{"success":true,"processed":1,"outsideHours":0,"notCalled":1,"stopped":null,"running":false}' });
  });

  it("answers 500 when the run fails, instead of hanging, and logs no error text", async () => {
    const lines: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => void lines.push(args));
    h.findLeads.mockRejectedValueOnce(new Error("MARKER phone +15550100"));

    expect(await post("/api/campaigns/camp-a/followups", {})).toEqual({ status: 500, body: FAILED });

    expect(lines.flat().map(String).join(" ") + h.logLines.join("")).not.toContain("MARKER");
    expect(h.logLines).toHaveLength(1);
    expect(JSON.parse(h.logLines[0])).toMatchObject({ route: "/api/campaigns/:id/followups" });
    spy.mockRestore();
  });

  it("reports a failure after the answer, without its text", async () => {
    const later = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      later(fn, ms === 10_000 ? 0 : ms)) as unknown as typeof setTimeout);
    let fail = (_: Error) => {};
    h.findLeads.mockReset().mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const res = await post("/api/campaigns/camp-a/followups", {});
    timers.mockRestore();
    expect(JSON.parse(res.body)).toMatchObject({ processed: 0, running: true });
    fail(new Error("MARKER phone +15550100"));
    await vi.waitFor(() => expect(h.logLines).toHaveLength(1));
    expect(h.logLines[0]).not.toContain("MARKER");
  });

  it("cannot run another organisation's campaign", async () => {
    const res = await post("/api/campaigns/camp-a/followups", {}, "org-b");
    // The token names org-b but the user is in org-a, so the session is refused.
    expect(res.status).toBe(401);
    h.findCampaign.mockResolvedValueOnce(null);
    expect((await post("/api/campaigns/camp-b/followups", {})).status).toBe(404);
    expect(h.findCampaign).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: "camp-b", organizationId: "org-a" } })
    );
    expect(h.outgoing).toEqual([]);
    expect(h.updateLead).not.toHaveBeenCalled();
  });
});
