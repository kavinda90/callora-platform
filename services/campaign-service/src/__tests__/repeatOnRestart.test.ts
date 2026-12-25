/**
 * CAL-081 — a restart, a rerun or a second click dials nobody twice: what the
 * worker does with each answer of calling-service, how a run starts and stops,
 * the sweep and the concurrency slots.
 *
 * Real worker, routes and sweep on a fake database that honours query filters.
 * `fetch` stands in for calling-service; the claim itself is tested there.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { DelayedError } from "bullmq";
import { prisma } from "@callora/shared";
import { createApp } from "../app.js";
import { campaignCallsWorker } from "../workers/index.js";
import { callCompletedWorker } from "../workers/callCompletedWorker.js";
import { sweep } from "../workers/sweep.js";
import { acquireSlot, releaseSlot, renewSlot, snapshotInFlight } from "../lib/tenantConcurrency.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.VAPI_PRIVATE_KEY = "test-vapi-key";
  process.env.VAPI_PHONE_NUMBER_ID = "test-phone-id";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.LEAD_SERVICE_URL = "http://lead.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  /** Sorted sets: key → member → score. */
  const sets = new Map<string, Map<string, number>>();
  const set = (key: string) => {
    if (!sets.has(key)) sets.set(key, new Map());
    return sets.get(key)!;
  };
  const redis = {
    zadd: async (key: string, ...args: (string | number)[]) => {
      const onlyExisting = args[0] === "XX";
      const [score, member] = (onlyExisting ? args.slice(1) : args) as [number, string];
      if (!onlyExisting || set(key).has(member)) set(key).set(member, score);
    },
    zrem: async (key: string, member: string) => Number(set(key).delete(member)),
    zremrangebyscore: async (key: string, _min: string, max: number) => {
      for (const [m, score] of set(key)) if (score <= max) set(key).delete(m);
    },
    zcard: async (key: string) => set(key).size,
    zcount: async (key: string, min: number) => [...set(key).values()].filter((s) => s >= min).length,
    pexpire: async () => 1,
    keys: async (pattern: string) => [...sets.keys()].filter((k) => k.startsWith(pattern.slice(0, -1))),
    multi: () => {
      const queued: (() => Promise<unknown>)[] = [];
      const chain: any = new Proxy(
        {},
        {
          get: (_t, op: string) =>
            op === "exec"
              ? async () => {
                  const out: [null, unknown][] = [];
                  for (const run of queued) out.push([null, await run()]);
                  return out;
                }
              : (...args: unknown[]) => void queued.push(() => (redis as any)[op](...args)),
        },
      );
      return chain;
    },
  };
  return {
    sets,
    redis,
    stop: new AbortController(),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    getJob: vi.fn(async (_id: string): Promise<unknown> => undefined),
    expireClaims: vi.fn(async (_ms: number) => 0),
    quota: vi.fn(async () => undefined),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  // The fake has no campaign → organization relation.
  const campaign = new Proxy(fake.campaign, {
    get: (delegate, op: string) =>
      op === "findUnique"
        ? async ({ include, ...args }: any) => {
            const row = await delegate.findUnique({ ...args, include: include?.leads ? undefined : undefined });
            if (!row) return null;
            return {
              ...row,
              ...(include?.organization && {
                organization: await fake.organization.findUnique({ where: { id: row.organizationId } }),
              }),
              ...(include?.leads && { leads: await fake.lead.findMany({ where: { campaignId: row.id } }) }),
            };
          }
        : delegate[op],
  });
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: new Proxy(fake, { get: (t, p: string) => (p === "campaign" ? campaign : t[p]) }),
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    assertWithinQuota: h.quota,
    expireClaims: h.expireClaims,
    get stopping() {
      return h.stop.signal;
    },
    giveUp: new AbortController().signal,
  };
});
vi.mock("bullmq", () => ({
  DelayedError: class DelayedError extends Error {},
  Queue: class {},
  Worker: class {
    constructor(_name: string, readonly processor: (job: unknown, token: string) => Promise<unknown>) {}
    on() {
      return this;
    }
  },
}));
vi.mock("../lib/queue.js", () => ({
  redisConnection: h.redis,
  callQueue: { add: h.queueAdd, getJob: h.getJob },
  publishCampaignProgress: async () => undefined,
}));
vi.mock("../lib/tcpaSeed.js", () => ({ ensureCallWindowDefaults: async () => ({ seeded: 0 }) }));
vi.mock("../lib/callWindow.js", () => ({
  isWithinAllowedWindow: () => true,
  nextAllowedWindow: () => new Date(Date.now() + 60_000),
  inferStateFromAreaCode: () => null,
}));

type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
}
const db = prisma as unknown as FakeDb;

const realFetch = globalThis.fetch;
/** Bodies sent to calling-service. */
const requests: Row[] = [];
let answer: (body: Row, n: number) => Response | Promise<Response>;
const ok = () => Response.json({ callLogId: "cl", vapiCallId: "vapi" });
const reply = (status: number, error?: string, extra: Row = {}) => () => Response.json({ error, ...extra }, { status });
const unreachable = () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
};

vi.stubGlobal("fetch", async (url: any, init?: any) => {
  if (String(url).includes("/internal/call-result/")) return Response.json({ status: "NO_ANSWER" });
  const body = JSON.parse(init?.body ?? "{}");
  requests.push(body);
  return answer(body, requests.length);
});

const spies = (["log", "warn", "error", "info"] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation(() => undefined),
);
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
beforeAll(() => {
  server = createApp().listen(0);
});
afterAll(() => {
  server.close();
  spies.forEach((s) => s.mockRestore());
  vi.unstubAllGlobals();
});

const LEADS = ["l1", "l2", "l3"];
const PAST = () => new Date(Date.now() - 3_600_000);

function seed(org = "a", campaign: Row = {}, lead: Row = {}) {
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null, obFirstCallAt: null });
  db.seed("campaign", { id: `camp-${org}`, organizationId: org, status: "RUNNING", jobId: "run-1", updatedAt: PAST(), ...campaign });
  for (const id of LEADS) {
    db.seed("lead", { id: `${org}-${id}`, organizationId: org, campaignId: `camp-${org}`, businessName: id, phone: `+1555${org}${id}`, status: "NEW", callAttempts: 0, bestCallHourLocal: null, bestCallDow: null, ...lead });
  }
}

beforeEach(() => {
  db.reset();
  h.sets.clear();
  h.stop = new AbortController();
  for (const f of [h.queueAdd, h.getJob, h.expireClaims, h.quota]) f.mockClear();
  h.getJob.mockImplementation(async () => undefined);
  h.queueAdd.mockImplementation(async () => undefined);
  requests.length = 0;
  answer = ok;
});

const moveToDelayed = vi.fn(async (_at: number, _token: string) => undefined);
const updateData = vi.fn(async (_data: Row) => undefined);
function makeJob(data: Row = {}, id = "run-1") {
  return {
    id,
    name: "processCampaignCalls",
    data: { campaignId: "camp-a", organizationId: "a", leadIds: LEADS.map((l) => `a-${l}`), attempts: [0, 0, 0], ...data },
    updateProgress: async () => undefined,
    updateData,
    moveToDelayed,
  };
}
const run = (data?: Row, id?: string) => {
  moveToDelayed.mockClear();
  updateData.mockClear();
  return (campaignCallsWorker as unknown as { processor: (j: unknown, t: string) => Promise<unknown> }).processor(makeJob(data, id), "tok");
};
const campaignStatus = (org = "a") => db.row("campaign", `camp-${org}`)!.status;
const leads = () => LEADS.map((l) => db.row("lead", `a-${l}`)!.status);
const delayedFor = () => moveToDelayed.mock.calls[0][0] - Date.now();

async function api(method: string, path: string, org = "a") {
  db.seed("user", { id: `u-${org}`, organizationId: org, role: "ADMIN", tokenVersion: 0, emailVerified: true, organization: { status: "ACTIVE", gdprDeletedAt: null } });
  const token = jwt.sign({ userId: `u-${org}`, organizationId: org, role: "ADMIN", tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
  const res = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/campaigns/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: (await res.json()) as any };
}

describe("worker: the answers of calling-service", () => {
  it.each([
    ["200", ok],
    ["409 already_handled", reply(409, "already_handled", { state: "ACCEPTED" })],
    ["409 duplicate", reply(409, "duplicate")],
    ["422 call_rejected", reply(422, "call_rejected")],
    ["504 result_unknown", reply(504, "result_unknown")],
  ])("%s: next lead, nothing written to the lead", async (_label, response) => {
    seed();
    answer = response;

    await expect(run()).resolves.toEqual({ status: "COMPLETED", processed: 3 });

    expect(requests.map((r) => [r.leadId, r.attempt, r.runId])).toEqual(LEADS.map((l) => [`a-${l}`, 0, "run-1"]));
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(db.rows("callLog")).toEqual([]);
    expect(campaignStatus()).toBe("COMPLETED");
  });

  it("409 run_stopped: stops the loop and writes no status", async () => {
    seed();
    answer = reply(409, "run_stopped");

    await expect(run()).resolves.toMatchObject({ status: "SUPERSEDED" });

    expect(requests).toHaveLength(1);
    expect(campaignStatus()).toBe("RUNNING");
  });

  it.each([
    ["503 vendor_unavailable", reply(503, "vendor_unavailable")],
    ["no connection", unreachable],
  ])("%s: hands the same job back for 30 s", async (_label, response) => {
    seed();
    answer = response;

    await expect(run()).rejects.toThrow(DelayedError);

    expect(requests).toHaveLength(1);
    expect(moveToDelayed).toHaveBeenCalledExactlyOnceWith(expect.any(Number), "tok");
    expect(delayedFor()).toBeGreaterThan(29_000);
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(campaignStatus()).toBe("RUNNING");
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it.each([
    ["503 vendor_key_unavailable", reply(503, "vendor_key_unavailable"), 0],
    ["429", reply(429, "quota_exceeded"), 0],
    ["429 blocked", reply(429, "quota_exceeded", { blocked: true }), 1],
  ])("%s: pauses the campaign", async (_label, response, audits) => {
    seed();
    answer = response;

    await expect(run()).resolves.toMatchObject({ status: "PAUSED_QUOTA" });

    expect(requests).toHaveLength(1);
    expect(campaignStatus()).toBe("PAUSED_QUOTA");
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(db.rows("auditLog")).toHaveLength(audits);
  });

  it.each([
    ["dnc_blocked", "SKIPPED_DNC"],
    ["consent_required", "SKIPPED_NO_CONSENT"],
  ])("451 %s: the waiting lead is skipped", async (error, status) => {
    seed();
    answer = reply(451, error);

    await run();

    expect(leads()).toEqual([status, status, status]);
    expect(db.rows("callLog")).toHaveLength(3);
    expect(db.rows("auditLog")).toHaveLength(3);
  });

  it("451 for a lead that has moved on writes nothing", async () => {
    seed();
    answer = async (body) => {
      await prisma.lead.update({ where: { id: body.leadId }, data: { status: "CALLED", callAttempts: 1 } });
      return reply(451, "dnc_blocked")();
    };

    await run();

    expect(leads()).toEqual(["CALLED", "CALLED", "CALLED"]);
    expect(db.rows("callLog")).toEqual([]);
    expect(db.rows("auditLog")).toEqual([]);
  });

  it.each([
    ["500", reply(500, "boom")],
    ["404", reply(404, "not found")],
    ["504 from a proxy", reply(504)],
    ["503 without a number", reply(503, "no_available_number")],
    ["409 it doesn't know", reply(409, "something_else")],
    [
      "a lost answer",
      () => {
        throw new TypeError("socket hang up");
      },
    ],
  ])("%s: leaves the lead, goes on, and tries again later", async (_label, response) => {
    seed();
    answer = (_body, n) => (n === 1 ? response() : ok());

    await expect(run()).rejects.toThrow(DelayedError);

    expect(requests).toHaveLength(3);
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(campaignStatus()).toBe("RUNNING");
    // Two were handled, so the round doesn't count against the run.
    expect(updateData).toHaveBeenCalledWith(expect.objectContaining({ emptyRounds: 0 }));
  });

  it("20 rounds that handle nothing: STOPPED, leads untouched", async () => {
    seed();
    answer = reply(500);

    await expect(run({ emptyRounds: 18 })).rejects.toThrow(DelayedError);
    expect(updateData).toHaveBeenCalledWith(expect.objectContaining({ emptyRounds: 19 }));
    await expect(run({ emptyRounds: 19 })).resolves.toMatchObject({ status: "STOPPED" });

    expect(moveToDelayed).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("STOPPED");
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
  });

  it.each(["findFirst", "updateMany"])("a database error (lead.%s) never marks a lead FAILED", async (op) => {
    seed();
    answer = reply(451, "dnc_blocked");
    db.failOnce("lead", op);

    await expect(run()).rejects.toThrow(DelayedError);

    expect(leads()).not.toContain("FAILED");
    expect(leads()[0]).toBe("NEW");
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("an error outside one lead hands the job back too", async () => {
    seed();
    db.failOnce("campaign", "findFirst");

    await expect(run()).rejects.toThrow(DelayedError);

    expect(requests).toEqual([]);
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("a copy that has lost the job writes no status", async () => {
    seed();
    answer = reply(503, "vendor_unavailable");
    const job = makeJob();
    job.moveToDelayed = vi.fn(async () => {
      throw new Error("Missing lock for job");
    });
    const processor = (campaignCallsWorker as unknown as { processor: (j: unknown, t: string) => Promise<unknown> }).processor;

    await expect(processor(job, "stale")).rejects.toThrow("Missing lock");

    expect(campaignStatus()).toBe("RUNNING");
  });
});

describe("worker: reruns and late copies", () => {
  it("a second run of the same job dials nobody", async () => {
    seed();
    answer = async (body) => {
      await prisma.lead.update({ where: { id: body.leadId }, data: { status: "CALLED", callAttempts: 1 } });
      return ok();
    };
    await run();
    // A no-answer makes the lead wait again, with a newer attempt number.
    await prisma.lead.update({ where: { id: "a-l1" }, data: { status: "PENDING_RETRY" } });
    await prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "RUNNING" } });
    requests.length = 0;

    await expect(run()).resolves.toMatchObject({ status: "COMPLETED" });

    expect(requests).toEqual([]);
  });

  it("a job queued before CAL-081 goes through the claim with the lead's attempt", async () => {
    seed("a", {}, { status: "PENDING_RETRY", callAttempts: 2, nextCallAt: PAST() });
    await prisma.lead.update({ where: { id: "a-l2" }, data: { nextCallAt: new Date(Date.now() + 3_600_000) } });

    await run({ attempts: undefined });

    // l2 is not due yet.
    expect(requests.map((r) => [r.leadId, r.attempt])).toEqual([["a-l1", 2], ["a-l3", 2]]);
  });

  it("cancel, then start: the old copy does nothing", async () => {
    seed();
    expect((await api("POST", "camp-a/cancel")).status).toBe(200);
    expect(campaignStatus()).toBe("CANCELLED");
    await expect(run()).resolves.toMatchObject({ status: "CANCELLED" });

    const started = await api("POST", "camp-a/call");
    await expect(run()).resolves.toMatchObject({ status: "SUPERSEDED" });
    expect(requests).toEqual([]);
    expect(campaignStatus()).toBe("RUNNING");

    await run({}, started.body.jobId);
    expect(requests).toHaveLength(3);
  });

  it("a copy that wakes up after a new start stops before the next lead and writes nothing", async () => {
    seed();
    answer = async () => {
      await prisma.campaign.update({ where: { id: "camp-a" }, data: { jobId: "run-2" } });
      return ok();
    };

    await expect(run()).resolves.toEqual({ status: "SUPERSEDED", processed: 1 });

    expect(requests).toHaveLength(1);
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("an old copy can't pause the newer run", async () => {
    seed();
    answer = async () => {
      await prisma.campaign.update({ where: { id: "camp-a" }, data: { jobId: "run-2" } });
      return reply(429, "quota_exceeded")();
    };

    await run();

    expect(campaignStatus()).toBe("RUNNING");
  });

  it("shutting down: no new lead, the job is handed back", async () => {
    seed();
    answer = () => {
      h.stop.abort();
      return ok();
    };

    await expect(run()).rejects.toThrow(DelayedError);

    expect(requests).toHaveLength(1);
    expect(delayedFor()).toBeLessThan(2_000);
    expect(updateData).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("RUNNING");
    // The slot is free again.
    expect(h.sets.get("callora:slots:a")?.size).toBe(0);
  });
});

describe("start", () => {
  it("two clicks give one job, named on the campaign before it is queued", async () => {
    seed("a", { status: "DRAFT", jobId: null });
    let atEnqueue: Row | undefined;
    h.queueAdd.mockImplementation(async () => void (atEnqueue = db.row("campaign", "camp-a")));

    const [one, two] = await Promise.all([api("POST", "camp-a/call"), api("POST", "camp-a/call")]);

    expect([one.status, two.status].sort()).toEqual([200, 400]);
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
    const { jobId } = (one.status === 200 ? one : two).body;
    expect(atEnqueue).toMatchObject({ status: "RUNNING", jobId });
    expect(h.queueAdd.mock.calls[0]).toEqual([
      "processCampaignCalls",
      { campaignId: "camp-a", organizationId: "a", leadIds: ["a-l1", "a-l2", "a-l3"], attempts: [0, 0, 0] },
      { jobId },
    ]);
  });

  it.each(["STOPPED", "CANCELLED", "PAUSED_QUOTA"])("starts a %s campaign again", async (status) => {
    seed("a", { status });
    expect((await api("POST", "camp-a/call")).status).toBe(200);
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("a failed enqueue leaves it STOPPED and says nothing about why", async () => {
    seed("a", { status: "DRAFT" });
    h.queueAdd.mockRejectedValue(new Error("MARKER redis down"));

    const res = await api("POST", "camp-a/call");

    expect(res).toEqual({ status: 500, body: { error: "Could not start the campaign" } });
    expect(campaignStatus()).toBe("STOPPED");
  });
});

describe("sweep", () => {
  it("expires claims after two minutes and queues nothing", async () => {
    await sweep();
    expect(h.expireClaims).toHaveBeenCalledExactlyOnceWith(120_000);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it.each([undefined, "failed", "completed", "unknown"])("a job that is %s: STOPPED", async (state) => {
    seed();
    h.getJob.mockImplementation(async () => (state ? { getState: async () => state } : undefined));

    await sweep();

    expect(h.getJob).toHaveBeenCalledWith("run-1");
    expect(campaignStatus()).toBe("STOPPED");
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it.each(["active", "waiting", "delayed", "prioritized"])("a job that is %s is left running", async (state) => {
    seed();
    h.getJob.mockImplementation(async () => ({ getState: async () => state }));
    await sweep();
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("leaves a campaign changed within the last minute, and one without a job", async () => {
    seed("a", { updatedAt: new Date() });
    seed("b", { jobId: null });

    await sweep();

    expect(campaignStatus("a")).toBe("RUNNING");
    expect(campaignStatus("b")).toBe("RUNNING");
  });

  it("pauses a blocked organisation's campaign even with a live job", async () => {
    seed("a", { updatedAt: new Date() });
    seed("b", { updatedAt: new Date() });
    await prisma.organization.update({ where: { id: "a" }, data: { status: "PAST_DUE" } });
    h.getJob.mockImplementation(async () => ({ getState: async () => "delayed" }));

    await sweep();
    await sweep();

    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
    expect(campaignStatus("b")).toBe("RUNNING");
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_ORG_BLOCKED", organizationId: "a" })]);
  });

  it("an unreadable status or claim table doesn't stop the rest", async () => {
    seed();
    h.expireClaims.mockRejectedValueOnce(new Error("database unavailable"));
    db.failOnce("organization", "findMany");

    await sweep();

    expect(campaignStatus()).toBe("STOPPED");
  });
});

describe("concurrency slots", () => {
  const KEY = "callora:slots:slot-org";

  it("caps the jobs, lets a rerun take its own slot, and frees expired and released ones", async () => {
    expect(await acquireSlot("slot-org", "j1")).toEqual({ acquired: true });
    expect(await acquireSlot("slot-org", "j2")).toEqual({ acquired: true });
    expect(await acquireSlot("slot-org", "j1")).toEqual({ acquired: true });
    expect(await acquireSlot("slot-org", "j3")).toMatchObject({ acquired: false, reason: "cap" });
    expect([...h.sets.get(KEY)!.keys()].sort()).toEqual(["j1", "j2"]);

    // j1's process died: its member runs out, whatever others try meanwhile.
    h.sets.get(KEY)!.set("j1", Date.now() - 1);
    expect(await acquireSlot("slot-org", "j3")).toEqual({ acquired: true });

    await releaseSlot("slot-org", "j2");
    expect(await snapshotInFlight()).toEqual([{ organizationId: "slot-org", inFlight: 1 }]);
  });

  it("renewing does not bring back a released slot", async () => {
    await acquireSlot("slot-org", "j1");
    await releaseSlot("slot-org", "j1");
    await renewSlot("slot-org", "j1");
    expect(h.sets.get(KEY)!.size).toBe(0);
  });
});

describe("follow-up run", () => {
  let timers: { mockRestore(): void };
  afterEach(() => timers.mockRestore());
  beforeEach(() => {
    // The route waits 5 seconds between polls.
    const later = globalThis.setTimeout;
    timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      later(fn, ms === 5000 ? 0 : ms)) as unknown as typeof setTimeout);
    seed("a", { status: "COMPLETED" }, { status: "PENDING_RETRY", callAttempts: 1, nextCallAt: PAST(), interestScore: 0 });
    // Another organisation's lead that names this campaign is not this caller's.
    db.seed("lead", { id: "intruder", organizationId: "b", campaignId: "camp-a", status: "PENDING_RETRY", callAttempts: 1, nextCallAt: PAST() });
  });

  /** As calling-service leaves a lead it has dialled. */
  const dialled = async (body: Row, extra: Row = {}) => {
    await prisma.lead.update({ where: { id: body.leadId }, data: { status: "CALLED", callAttempts: 2, ...extra } });
    return ok();
  };

  it("names the attempt and writes the result of its own call only", async () => {
    answer = (body) =>
      // l2 was re-armed during the call, l3 has a newer attempt.
      dialled(body, body.leadId === "a-l2" ? { status: "PENDING_FOLLOWUP" } : body.leadId === "a-l3" ? { callAttempts: 3 } : {});

    expect((await api("POST", "camp-a/followups")).body).toEqual({ success: true, processed: 3 });

    expect(requests.map((r) => [r.leadId, r.attempt, r.runId])).toEqual(LEADS.map((l) => [`a-${l}`, 1, undefined]));
    expect(leads()).toEqual(["DISQUALIFIED", "PENDING_FOLLOWUP", "CALLED"]);
    expect(db.row("lead", "intruder")!.status).toBe("PENDING_RETRY");
  });

  it("starts no call once shutting down, and writes no made-up result", async () => {
    answer = (body) => {
      h.stop.abort();
      return dialled(body);
    };

    expect((await api("POST", "camp-a/followups")).body).toEqual({ success: true, processed: 0 });

    expect(requests).toHaveLength(1);
    expect(leads()).toEqual(["CALLED", "PENDING_RETRY", "PENDING_RETRY"]);
  });
});

describe("GET /campaigns/:id", () => {
  it("gives unknownSince only for the current attempt, in the caller's organisation", async () => {
    seed("a", {}, { status: "CALL_UNKNOWN", callAttempts: 2, interestScore: 0 });
    const at = new Date("2026-12-25T10:00:00Z");
    const attempt = (id: string, leadId: string, n: number, extra: Row = {}) =>
      db.seed("contactAttempt", { id, organizationId: "a", campaignId: "camp-a", channel: "CALL", state: "UNKNOWN", leadId, stepKey: `lead:${leadId}:${n}`, claimedAt: at, ...extra });
    attempt("x1", "a-l1", 2);
    attempt("x2", "a-l2", 1);
    attempt("x3", "a-l3", 2, { organizationId: "b" });

    const { body } = await api("GET", "camp-a");

    expect(Object.fromEntries(body.leads.map((l: Row) => [l.id, l.unknownSince]))).toEqual({
      "a-l1": at.toISOString(),
      "a-l2": null,
      "a-l3": null,
    });
  });
});

describe("callCompleted after a no-answer", () => {
  async function finished(attempt: number | null, lead: Row = {}) {
    seed("a", {}, { status: "CALLED", callAttempts: 2, ...lead });
    db.seed("callLog", { id: "log", leadId: "a-l1", status: "NO_ANSWER", vapiCallId: "v1" });
    if (attempt !== null) {
      db.seed("contactAttempt", { id: "att", organizationId: "a", leadId: "a-l1", vendorId: "v1", stepKey: `lead:a-l1:${attempt}` });
    }
    await callCompletedWorker({ data: { vapiCallId: "v1", callLogId: "log", leadId: "a-l1" } } as never);
    return db.row("lead", "a-l1")!.status;
  }

  it("re-arms the lead for its latest attempt", async () => {
    expect(await finished(2)).toBe("PENDING_RETRY");
  });
  it.each([1, null])("a replayed job (attempt %s) re-arms nothing", async (attempt) => {
    expect(await finished(attempt)).toBe("CALLED");
  });
  it("keeps a re-arm the user made", async () => {
    expect(await finished(2, { status: "PENDING_FOLLOWUP" })).toBe("PENDING_FOLLOWUP");
  });
});
