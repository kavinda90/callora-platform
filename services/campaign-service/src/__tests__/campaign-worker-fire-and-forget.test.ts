import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * Verifies the fire-and-forget refactor of the campaign-service campaignWorker:
 *   - For N leads, calls calling-service /internal/call exactly N times.
 *   - Writes no CallLog and no lead status: calling-service does both (CAL-081).
 *   - Does NOT poll calling-service for completion.
 *   - Completes a 5-lead campaign without waiting, with a mocked HTTP layer
 *     (proves no setTimeout-based polling loop is on the hot path).
 */

process.env.VAPI_PRIVATE_KEY = "test-vapi-key";
process.env.VAPI_PHONE_NUMBER_ID = "test-phone-id";
process.env.CALLING_SERVICE_URL = "http://calling-service:4004";
process.env.NOTIFICATION_SERVICE_URL = "http://notification-service:4008";
process.env.LEAD_SERVICE_URL = "http://lead-service:4003";
process.env.REDIS_URL = "redis://localhost:6379";
process.env.DATABASE_URL = "postgresql://localhost:5432/none";

interface FakeCampaign {
  id: string;
  organizationId: string;
  name: string;
  status: string;
  jobId: string;
  organization: {
    id: string;
    aiCallerName: string | null;
    aiCallerCompany: string | null;
    aiCallerPhone: string | null;
    aiSystemPrompt: string | null;
  };
}

interface FakeLead {
  id: string;
  organizationId: string;
  businessName: string;
  phone: string | null;
  status: string;
  callAttempts: number;
}

const state = {
  campaign: null as FakeCampaign | null,
  leads: new Map<string, FakeLead>(),
  leadWrites: 0,
  campaignUpdates: [] as string[],
  recordedUsage: 0,
};

// Mock @callora/shared so we don't pull Prisma / Redis / quota into the test.
vi.mock("@callora/shared", async () => {
  return {
    internalHeaders: (await vi.importActual<any>("../../../../shared/src/internal")).internalHeaders,
    prisma: {
      campaign: {
        findUnique: vi.fn(async ({ where }: any) => {
          if (state.campaign && state.campaign.id === where.id) return state.campaign;
          return null;
        }),
        findFirst: vi.fn(async () => state.campaign),
        // Conditional writes only: a cancel is never replaced.
        updateMany: vi.fn(async ({ where, data }: any) => {
          const c = state.campaign;
          if (!c || c.id !== where.id || c.jobId !== where.jobId) return { count: 0 };
          if (where.status.notIn?.includes(c.status)) return { count: 0 };
          if (typeof where.status === "string" && c.status !== where.status) return { count: 0 };
          c.status = data.status;
          state.campaignUpdates.push(data.status);
          return { count: 1 };
        }),
      },
      lead: {
        findFirst: vi.fn(async ({ where }: any) => state.leads.get(where.id) ?? null),
        updateMany: vi.fn(async () => {
          state.leadWrites += 1;
          return { count: 1 };
        }),
      },
      // Wave O2 onboarding milestone (first call placed).
      organization: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      // Compliance/call-window audit trail written by the worker (Phase 2+).
      auditLog: {
        create: vi.fn(async ({ data }: any) => ({ id: "al-1", ...data })),
      },
    },
    assertWithinQuota: vi.fn(async () => {}),
    recordUsage: vi.fn(async () => {
      state.recordedUsage += 1;
    }),
    reportError: vi.fn(),
    stopping: new AbortController().signal,
    giveUp: new AbortController().signal,
  };
});

// TCPA call-window check depends on the wall clock; pin it open so the test
// is deterministic. (src/lib/callWindow.ts has no tests yet — tracked in the backlog.)
vi.mock("../lib/callWindow.js", () => ({
  isWithinAllowedWindow: () => true,
  nextAllowedWindow: () => new Date(Date.now() + 60_000),
  inferStateFromAreaCode: () => null,
}));

// Mock the queue module so we don't open a real Redis connection.
vi.mock("../lib/queue.js", () => {
  return {
    callQueue: { add: vi.fn(async () => ({ id: "fake-job" })) },
    // Live progress events (SSE) — not under test here.
    publishCampaignProgress: vi.fn(async () => undefined),
  };
});

// Spy on global fetch — the worker hits calling-service through it.
const fetchMock = vi.fn();
(globalThis as any).fetch = fetchMock;

// Spy on setTimeout to assert the worker is not polling.
const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

beforeEach(() => {
  state.campaign = {
    id: "camp-1",
    organizationId: "org-1",
    name: "Test campaign",
    status: "RUNNING",
    jobId: "run-1",
    organization: {
      id: "org-1",
      aiCallerName: "Alex",
      aiCallerCompany: "Callora",
      aiCallerPhone: "+15555550100",
      aiSystemPrompt: null,
    },
  };
  state.leads.clear();
  state.leadWrites = 0;
  state.campaignUpdates = [];
  state.recordedUsage = 0;
  fetchMock.mockReset();
  setTimeoutSpy.mockClear();

  // Default: every /internal/call returns a unique vapiCallId immediately.
  let n = 0;
  fetchMock.mockImplementation(async (_url: string, _opts: any) => {
    n += 1;
    return new Response(
      JSON.stringify({ callLogId: `cl-${n}`, vapiCallId: `vapi-${n}` }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });
});

function makeJob(leadIds: string[]) {
  for (const id of leadIds) {
    state.leads.set(id, {
      id,
      organizationId: "org-1",
      businessName: `Biz ${id}`,
      phone: `+1555000${id.padStart(4, "0")}`,
      status: "NEW",
      callAttempts: 0,
    });
  }
  return {
    id: "run-1",
    data: {
      campaignId: "camp-1",
      organizationId: "org-1",
      leadIds,
      attempts: leadIds.map(() => 0),
    },
    updateProgress: vi.fn(async () => {}),
  } as any;
}

describe("campaign-service campaignWorker (fire-and-forget)", () => {
  it("fires N /internal/call requests for N leads without polling", async () => {
    const { campaignWorker } = await import("../workers/campaignWorker.js");
    const job = makeJob(["1", "2", "3", "4", "5"]);

    const start = Date.now();
    const result = await campaignWorker(job);
    const elapsed = Date.now() - start;

    expect(result).toEqual({ status: "COMPLETED", processed: 5 });

    // Exactly 5 calls to calling-service /internal/call, no /call-result polling.
    expect(fetchMock).toHaveBeenCalledTimes(5);
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain("/internal/call");
      expect(String(call[0])).not.toContain("/call-result");
    }

    // Each request names the attempt and the run it belongs to.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ leadId: "1", attempt: 0, runId: "run-1" });

    // calling-service writes the lead and the call log; the worker must not.
    expect(state.leadWrites).toBe(0);

    // RUNNING was set by the start; the worker only completes.
    expect(state.campaignUpdates).toEqual(["COMPLETED"]);

    // Hot path must not call setTimeout (no polling / sleep loop).
    expect(setTimeoutSpy).not.toHaveBeenCalled();

    // Waiting for a call takes minutes; the margin is for a busy machine.
    expect(elapsed).toBeLessThan(2000);

    // Usage is metered inside calling-service (vapi.initiateCall → meterAndCharge).
    // The worker must NOT record usage itself, or every call would be billed twice.
    expect(state.recordedUsage).toBe(0);
  });

  it("pauses the campaign when quota is exhausted mid-run", async () => {
    const shared = await import("@callora/shared");
    let n = 0;
    (shared.assertWithinQuota as any).mockImplementation(async () => {
      n += 1;
      if (n > 2) throw new Error("quota exhausted");
    });

    const { campaignWorker } = await import("../workers/campaignWorker.js");
    const job = makeJob(["1", "2", "3", "4", "5"]);
    const result = await campaignWorker(job);

    expect(result).toEqual({ status: "PAUSED_QUOTA", processed: 2 });
    expect(state.campaignUpdates).toEqual(["PAUSED_QUOTA"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
