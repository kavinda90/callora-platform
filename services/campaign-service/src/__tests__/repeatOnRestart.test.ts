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
  process.env.BILLING_SERVICE_URL = "http://billing.test";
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
    window: { open: true, states: [] as (string | null)[] },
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
              ...(include?.leads && { leads: await fake.lead.findMany({ where: { campaignId: row.id }, include: include.leads.include }) }),
            };
          }
        : delegate[op],
  });
  // Nor campaign → leads, which the sweep filters on.
  const findMany = async ({ where, take, ...args }: any) => {
    const { leads, ...rest } = where;
    const rows = await fake.campaign.findMany({ ...args, where: rest });
    if (!leads) return rows.slice(0, take);
    const found = [];
    for (const row of rows) {
      if (await fake.lead.count({ where: { ...leads.some, campaignId: row.id } })) found.push(row);
    }
    return found.slice(0, take);
  };
  const campaigns = new Proxy(campaign, { get: (d, op: string) => (op === "findMany" ? findMany : d[op]) });
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    // The real check, which asks `cap`; the stub allows everything.
    ...(await vi.importActual<any>("../../../../shared/src/quota/gemini").then(({ reserveSpend, refusalAnswer }) => ({ reserveSpend, refusalAnswer }))),
    prisma: new Proxy(fake, { get: (t, p: string) => (p === "campaign" ? campaigns : t[p]) }),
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
  isWithinAllowedWindow: ([state]: (string | null)[]) => {
    h.window.states.push(state);
    return h.window.open;
  },
  nextAllowedWindow: () => new Date(Date.now() + 60_000),
  callStates: (phone: string, state: string | null) => [state ?? `area of ${phone}`],
}));

type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const realFetch = globalThis.fetch;
/** Bodies sent to calling-service. */
const requests: Row[] = [];
/** Bodies of the spend-cap checks. */
const capChecks: Row[] = [];
let cap: () => Response | Promise<Response>;
let answer: (body: Row, n: number) => Response | Promise<Response>;
const ok = () => Response.json({ callLogId: "cl", vapiCallId: "vapi" });
const reply = (status: number, error?: string, extra: Row = {}) => () => Response.json({ error, ...extra }, { status });
const unreachable = () => {
  throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
};

vi.stubGlobal("fetch", async (url: any, init?: any) => {
  if (String(url).includes("/internal/call-result/")) return Response.json({ status: "NO_ANSWER" });
  const body = JSON.parse(init?.body ?? "{}");
  if (String(url) === "http://billing.test/internal/spend-cap/check") {
    capChecks.push(body);
    return cap();
  }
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
    db.seed("lead", { id: `${org}-${id}`, organizationId: org, campaignId: `camp-${org}`, businessName: id, phone: `+1555${org}${id}`, status: "NEW", callAttempts: 0, consentGiven: true, doNotCall: false, bestCallHourLocal: null, bestCallDow: null, ...lead });
  }
}

beforeEach(() => {
  db.reset();
  h.sets.clear();
  h.stop = new AbortController();
  h.window.open = true;
  for (const f of [h.queueAdd, h.getJob, h.expireClaims, h.quota]) f.mockClear();
  h.getJob.mockImplementation(async () => undefined);
  h.queueAdd.mockImplementation(async () => undefined);
  requests.length = 0;
  answer = ok;
  capChecks.length = 0;
  cap = ok;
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

async function api(method: string, path: string, org = "a", body?: Row) {
  db.seed("user", { id: `u-${org}`, organizationId: org, role: "ADMIN", tokenVersion: 0, emailVerified: true, organization: { status: "ACTIVE", gdprDeletedAt: null } });
  const token = jwt.sign({ userId: `u-${org}`, organizationId: org, role: "ADMIN", tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
  const res = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/campaigns/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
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

  it.each([
    ["unreadable_phone_number", "INVALID_PHONE", "BLOCKED_INVALID_PHONE", "CALL_BLOCKED_INVALID_PHONE"],
    ["country_not_called", "INVALID_PHONE", "BLOCKED_INVALID_PHONE", "CALL_BLOCKED_INVALID_PHONE"],
    ["lead_do_not_call", "SKIPPED_DNC", "BLOCKED_DNC", "CALL_BLOCKED_DNC"],
    ["blacklist", "SKIPPED_DNC", "BLOCKED_DNC", "CALL_BLOCKED_DNC"],
    ["dnc_tenant:TENANT_UPLOAD", "SKIPPED_DNC", "BLOCKED_DNC", "CALL_BLOCKED_DNC"],
    [undefined, "SKIPPED_DNC", "BLOCKED_DNC", "CALL_BLOCKED_DNC"],
  ])("451 dnc_blocked, source %s: the lead ends %s and is not tried again", async (source, status, callStatus, action) => {
    seed();
    answer = reply(451, "dnc_blocked", { source });

    await expect(run()).resolves.toEqual({ status: "COMPLETED", processed: 3 });

    expect(leads()).toEqual([status, status, status]);
    expect(db.rows("callLog").map((c) => c.status)).toEqual([callStatus, callStatus, callStatus]);
    expect(db.rows("auditLog").map((a) => a.action)).toEqual([action, action, action]);
    expect(campaignStatus()).toBe("COMPLETED");

    // Finished: neither a rerun of the job nor Start asks for them again.
    requests.length = 0;
    await run({}, "run-1");
    const started = await api("POST", "camp-a/call?force=true");
    expect(started.body).toMatchObject({ totalLeads: 0 });
    expect(requests).toEqual([]);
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
    ["503 spend_cap_check_failed", reply(503, "spend_cap_check_failed")],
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
    ["503 vendor_key_unavailable", reply(503, "vendor_key_unavailable"), "WORK_PAUSED_CALLING_OFF"],
    ["409 not set up", reply(409, "ai_caller_not_set_up"), "WORK_PAUSED_CALLER_NOT_SET_UP"],
    ["429", reply(429, "quota_exceeded"), "WORK_PAUSED_CALL_QUOTA"],
    ["429 trial", reply(429, "trial_call_cap_exceeded"), "WORK_PAUSED_TRIAL_CALL_CAP"],
    ["429 spending", reply(429, "spend_cap_exceeded"), "WORK_PAUSED_SPEND_CAP"],
    ["429 blocked", reply(429, "quota_exceeded", { blocked: true }), "WORK_PAUSED_ORG_BLOCKED"],
  ])("%s: pauses the campaign and records why", async (_label, response, action) => {
    seed();
    answer = response;

    await expect(run()).resolves.toMatchObject({ status: "PAUSED_QUOTA" });

    expect(requests).toHaveLength(1);
    expect(campaignStatus()).toBe("PAUSED_QUOTA");
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(db.rows("auditLog").map((a) => a.action)).toEqual([action]);
  });

  describe("calls that Vapi refuses for good (CAL-307)", () => {
    const refusal = reply(422, "call_rejected");
    const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
    const many = (status = "NEW") => {
      seed();
      const { id: _id, ...lead } = db.row("lead", "a-l1")!;
      for (const id of ids) db.seed("lead", { ...lead, id, status });
    };
    const runMany = () => run({ leadIds: ids, attempts: ids.map(() => 0) });

    it("five in a row pause the campaign", async () => {
      many();
      answer = refusal;
      await expect(runMany()).resolves.toEqual({ status: "PAUSED_QUOTA", processed: 5 });
      expect(requests).toHaveLength(5);
      expect(campaignStatus()).toBe("PAUSED_QUOTA");
      expect(db.rows("auditLog").map((a) => a.action)).toEqual(["WORK_PAUSED_CALLS_REFUSED"]);
    });

    it("counts on after the run was put back", async () => {
      many();
      let n = 0;
      answer = () => (++n % 4 ? refusal() : reply(503, "vendor_busy")());
      await expect(runMany()).rejects.toThrow(DelayedError);
      const saved = updateData.mock.lastCall![0] as Row;
      expect(saved.refused).toBe(3);
      await expect(run({ ...saved, leadIds: ids.slice(4), attempts: ids.slice(4).map(() => 0) })).resolves.toEqual({ status: "PAUSED_QUOTA", processed: 2 });
    });

    it("a call in between starts the count again", async () => {
      many();
      let n = 0;
      answer = () => (++n % 5 ? refusal() : ok());
      await expect(runMany()).resolves.toEqual({ status: "COMPLETED", processed: 12 });
    });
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

  it.each([
    ["500", reply(500), "WORK_STOPPED_UNAVAILABLE"],
    ["503 vendor_unavailable", reply(503, "vendor_unavailable"), "WORK_STOPPED_UNAVAILABLE"],
    ["503 number_not_provisioned", reply(503, "number_not_provisioned"), "WORK_STOPPED_NO_NUMBER"],
    ["503 no_available_number", reply(503, "no_available_number"), "WORK_STOPPED_NO_NUMBER"],
  ])("20 rounds that handle nothing (%s): STOPPED with the reason, leads untouched", async (_label, response, action) => {
    seed();
    answer = response;

    await expect(run({ emptyRounds: 18 })).rejects.toThrow(DelayedError);
    expect(updateData).toHaveBeenCalledWith(expect.objectContaining({ emptyRounds: 19 }));
    await expect(run({ emptyRounds: 19 })).resolves.toMatchObject({ status: "STOPPED" });

    expect(moveToDelayed).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("STOPPED");
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(db.rows("auditLog").map((r) => r.action)).toEqual([action]);
  });

  it("one lead that always fails: the run stops and says that the others are done (CAL-167)", async () => {
    seed();
    answer = (_body, n) => (n === 1 ? new Response(null, { status: 500 }) : ok());
    await expect(run()).rejects.toThrow(DelayedError);
    // Called since, so only the first is left.
    const [, ...others] = db.rows("lead");
    await prisma.lead.updateMany({ where: { id: { in: others.map((l) => l.id as string) } }, data: { status: "CALLED" } });
    answer = reply(500);

    await expect(run({ emptyRounds: 19 })).resolves.toMatchObject({ status: "STOPPED" });

    expect(leads()).toEqual(["NEW", "CALLED", "CALLED"]);
    expect(db.rows("auditLog").map((r) => r.action)).toEqual(["WORK_STOPPED_LEADS_LEFT"]);
  });

  it("Vapi has too many calls at once: the run waits, however long that lasts", async () => {
    seed();
    answer = reply(503, "vendor_busy");

    await expect(run({ emptyRounds: 19 })).rejects.toThrow(DelayedError);

    expect(requests).toHaveLength(1);
    expect(updateData).not.toHaveBeenCalled();
    expect(leads()).toEqual(["NEW", "NEW", "NEW"]);
    expect(campaignStatus()).toBe("RUNNING");
  });

  it("too many calls at once after one that was made: the empty rounds start again", async () => {
    seed();
    answer = (_body, n) => (n === 1 ? ok() : Response.json({ error: "vendor_busy" }, { status: 503 }));

    await expect(run({ emptyRounds: 19 })).rejects.toThrow(DelayedError);

    expect(updateData).toHaveBeenCalledWith(expect.objectContaining({ emptyRounds: 0 }));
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

describe("a call scheduled for later", () => {
  const LATER = () => new Date(Date.now() + 86_400_000);

  it.each([
    ["PENDING_RETRY", "nextCallAt"],
    ["PENDING_FOLLOWUP", "followUpAt"],
  ])("%s set while the campaign runs: this run leaves it alone", async (status, field) => {
    seed();
    await prisma.lead.update({ where: { id: "a-l2" }, data: { status, [field]: LATER() } });
    await run();
    expect(requests.map((r) => r.leadId)).toEqual(["a-l1", "a-l3"]);
    expect(db.row("lead", "a-l2")!.status).toBe(status);
  });

  it("Start leaves it out, and takes the ones that are due or have no time", async () => {
    seed("a", { status: "COMPLETED" }, { status: "PENDING_RETRY", nextCallAt: null });
    await prisma.lead.update({ where: { id: "a-l1" }, data: { nextCallAt: LATER() } });
    await prisma.lead.update({ where: { id: "a-l2" }, data: { nextCallAt: PAST() } });
    expect((await api("POST", "camp-a/call")).body.totalLeads).toBe(2);
    expect((h.queueAdd.mock.calls[0] as unknown[])[1]).toMatchObject({ leadIds: ["a-l2", "a-l3"] });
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

  it.each([
    ["the cap is reached", () => reply(402, "spend_cap_exceeded")(), 429, "spend_cap_exceeded"],
    ["the check fails", () => reply(500)(), 503, "spend_cap_check_failed"],
    ["billing is away", unreachable, 503, "spend_cap_check_failed"],
  ])("doesn't start when %s, and says so (CAL-180)", async (_what, billing, status, error) => {
    seed("a", { status: "DRAFT" });
    cap = billing;
    const res = await api("POST", "camp-a/call");
    expect(res).toMatchObject({ status, body: { error, explanation: expect.any(String) } });
    expect(campaignStatus()).toBe("DRAFT");
    expect(h.queueAdd).not.toHaveBeenCalled();
    // Cancelling costs nothing and asks nobody.
    capChecks.length = 0;
    expect((await api("POST", "camp-a/cancel")).status).toBe(200);
    expect(capChecks).toEqual([]);
  });

  it("a trial with fewer calls left than leads is asked first; the start takes nothing from its money (CAL-076)", async () => {
    seed("a", { status: "DRAFT" });
    await prisma.organization.update({ where: { id: "a" }, data: { status: "TRIAL" } });
    db.seed("plan", { id: "p", monthlyCallQuota: 1000, maxCallsPerMonth: null });
    db.seed("subscription", { id: "s", organizationId: "a", planId: "p", status: "TRIALING", stripeSubscriptionId: null });
    db.seed("usageRecord", { id: "old", organizationId: "a", periodStart: new Date(2025, 0, 1), callsMade: 23, leadsScraped: 0 });
    expect(await api("POST", "camp-a/call")).toMatchObject({ status: 429, body: { current: 23, limit: 25, requested: 3 } });
    expect(capChecks).toEqual([]);
    expect((await api("POST", "camp-a/call?force=true")).status).toBe(200);
    expect(capChecks).toEqual([expect.objectContaining({ orgId: "a", action: "campaign-run" })]);
  });

  it("the page gets the reason, until it is started again (CAL-167)", async () => {
    seed("a", { status: "PAUSED_QUOTA" });
    db.seed("auditLog", { id: "why", entity: "Campaign", entityId: "camp-a", organizationId: "a", action: "WORK_PAUSED_SPEND_CAP", createdAt: new Date(Date.now() - 1000) });
    expect((await api("GET", "camp-a")).body.stopReason).toMatch(/spending limit/);
    await api("POST", "camp-a/call");
    expect((await api("GET", "camp-a")).body.stopReason).toBeNull();
    expect(db.rows("auditLog").map((a) => a.action)).toContain("CAMPAIGN_RUN_STARTED");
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

describe("postponed calls", () => {
  const FUTURE = () => new Date(Date.now() + 3_600_000);
  const postpone = (id: string, nextCallAt: Date | null, more: Row = {}) =>
    prisma.lead.update({ where: { id }, data: { status: "PENDING_CALL_WINDOW", nextCallAt, ...more } });
  /** A completed campaign: l1 due, l2 not due, l3 NEW. */
  async function postponed(campaign: Row = {}, org = "a") {
    seed(org, { status: "COMPLETED", ...campaign }, { deletedAt: null });
    await postpone(`${org}-l1`, PAST());
    await postpone(`${org}-l2`, FUTURE());
  }
  const queued = () => h.queueAdd.mock.calls.map((c) => c[1] as Row);
  /** Best time is now far off: it would postpone any lead. */
  const badTime = () => {
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", hour12: false }).format(new Date()));
    return { bestCallHourLocal: (hour + 12) % 24, bestCallDow: 1, timezone: "UTC" };
  };

  it.each(["ACTIVE", "TRIAL"])("%s: the sweep runs the due leads only", async (status) => {
    await postponed();
    await prisma.organization.update({ where: { id: "a" }, data: { status: status as never } });
    await prisma.lead.update({ where: { id: "a-l3" }, data: { status: "PENDING_RETRY", nextCallAt: PAST() } });

    await sweep();

    expect(queued()).toEqual([{ campaignId: "camp-a", organizationId: "a", leadIds: ["a-l1"], attempts: [0] }]);
    expect(campaignStatus()).toBe("RUNNING");
    const { jobId } = db.row("campaign", "camp-a")!;
    expect(h.queueAdd.mock.calls[0][2]).toEqual({ jobId });

    await run(queued()[0], jobId);
    expect(requests.map((r) => r.leadId)).toEqual(["a-l1"]);
    expect(campaignStatus()).toBe("COMPLETED");
  });

  it.each(["CANCELLED", "PAUSED_QUOTA", "STOPPED", "FAILED", "DRAFT", "READY"])("never starts a %s campaign", async (status) => {
    await postponed({ status });
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe(status);
  });

  it.each(["__outreach__", "__DEMO__"])("never starts %s", async (name) => {
    await postponed({ name });
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("a cancel between the read and the start wins", async () => {
    await postponed();
    // The blacklist is read after the campaign, and before the start.
    db.after("blacklist", "findMany", () => void prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "CANCELLED" } }));

    await sweep();

    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("CANCELLED");
  });

  it.each(["PAST_DUE", "SUSPENDED", "CANCELED"])("%s: paused, and paying starts nothing", async (status) => {
    await postponed();
    await prisma.organization.update({ where: { id: "a" }, data: { status: status as never } });

    await sweep();
    await prisma.organization.update({ where: { id: "a" }, data: { status: "ACTIVE" } });
    await sweep();

    expect(campaignStatus()).toBe("PAUSED_QUOTA");
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_ORG_BLOCKED", entityId: "camp-a" })]);
  });

  it("another customer's due lead, wrongly linked, doesn't pause a finished campaign", async () => {
    await postponed();
    await prisma.lead.updateMany({ data: { organizationId: "b" } });
    await prisma.organization.update({ where: { id: "a" }, data: { status: "PAST_DUE" } });
    await sweep();
    expect(campaignStatus()).toBe("COMPLETED");
    expect(db.rows("auditLog")).toEqual([]);
  });

  it("an organisation being deleted starts nothing", async () => {
    await postponed();
    await prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("PAUSED_NO_CREDIT is left as it is", async () => {
    await postponed();
    await prisma.organization.update({ where: { id: "a" }, data: { status: "PAUSED_NO_CREDIT" as never } });
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("COMPLETED");
  });

  it("asks for the spend cap once a run, and only for a campaign it would start", async () => {
    await postponed();
    await postponed({ status: "CANCELLED" }, "b");
    await sweep();
    expect(capChecks).toEqual([{ orgId: "a", costCents: 100, action: "campaign-run" }]);
  });

  it.each([
    ["reached", reply(402, "spend_cap_exceeded")],
    ["unreadable", reply(500)],
    ["unreachable", unreachable],
  ])("spend cap %s: starts nothing, and starts once it allows", async (_name, refused) => {
    await postponed();
    cap = refused;
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("COMPLETED");

    cap = ok;
    await sweep();
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
  });

  it("a call due more than seven days ago waits for Start", async () => {
    const DAY = 86_400_000;
    await postponed();
    await postpone("a-l1", new Date(Date.now() - 7 * DAY - 60_000));
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(capChecks).toEqual([]);

    expect((await api("POST", "camp-a/call")).status).toBe(200);
    expect(queued()[0].leadIds).toContain("a-l1");
  });

  it("cancelling a completed campaign stops its postponed calls", async () => {
    await postponed();
    expect((await api("POST", "camp-a/cancel")).status).toBe(200);
    await sweep();
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("CANCELLED");
  });

  it("two sweeps at once start one run", async () => {
    await postponed();
    await Promise.all([sweep(), sweep()]);
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
  });

  it("leaves a lead without a time, one without a phone and a blacklisted one", async () => {
    seed("a", { status: "COMPLETED" }, { deletedAt: null });
    await postpone("a-l1", null);
    await postpone("a-l2", PAST(), { phone: null });
    await postpone("a-l3", PAST());
    db.seed("blacklist", { id: "x", organizationId: "a", phoneNumber: db.row("lead", "a-l3")!.phone });

    await sweep();

    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus()).toBe("COMPLETED");
  });

  it("puts at most 500 leads in a run, the longest due first", async () => {
    seed("a", { status: "COMPLETED" }, { deletedAt: null });
    const now = Date.now();
    for (let i = 500; i >= 0; i--) {
      db.seed("lead", { id: `many-${i}`, organizationId: "a", campaignId: "camp-a", phone: "+15550000000", status: "PENDING_CALL_WINDOW", callAttempts: 0, deletedAt: null, nextCallAt: new Date(now - 3_600_000 + i) });
    }
    await sweep();
    expect(queued()[0].leadIds).toHaveLength(500);
    expect(queued()[0].leadIds).not.toContain("many-500");
  });

  it("reaches campaigns beyond the first hundred", async () => {
    for (let i = 0; i < 101; i++) await postponed({}, `o${String(i).padStart(3, "0")}`);
    await sweep();
    expect(h.queueAdd).toHaveBeenCalledTimes(101);
  });

  it("Start takes the due ones with the new ones", async () => {
    await postponed({ status: "STOPPED" });

    const res = await api("POST", "camp-a/call");

    expect(res.body).toMatchObject({ totalLeads: 2 });
    expect([...queued()[0].leadIds].sort()).toEqual(["a-l1", "a-l3"]);
  });

  it("out of the window again: postponed again, no call", async () => {
    await postponed({ status: "RUNNING" });
    h.window.open = false;

    await run({ leadIds: ["a-l1"], attempts: [0] });

    expect(requests).toEqual([]);
    expect(db.row("lead", "a-l1")!.status).toBe("PENDING_CALL_WINDOW");
    expect(db.row("lead", "a-l1")!.nextCallAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("best time puts a lead off once, not again when its time has come", async () => {
    seed("a", {}, badTime());
    await run({ leadIds: ["a-l1"], attempts: [0] });
    expect(requests).toEqual([]);
    expect(db.row("lead", "a-l1")!.status).toBe("PENDING_CALL_WINDOW");

    await prisma.lead.update({ where: { id: "a-l1" }, data: { nextCallAt: PAST() } });
    await prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "RUNNING" } });
    await run({ leadIds: ["a-l1"], attempts: [0] });

    expect(requests.map((r) => r.leadId)).toEqual(["a-l1"]);
  });

  it("a rerun does not dial a lead that is not due", async () => {
    await postponed({ status: "RUNNING" });
    await run({ leadIds: ["a-l2"], attempts: [0] });
    expect(requests).toEqual([]);
  });

  it.each(["dnc_blocked", "consent_required"])("a due lead refused with %s is skipped, not called later", async (error) => {
    await postponed({ status: "RUNNING" });
    answer = reply(451, error);
    await run({ leadIds: ["a-l1"], attempts: [0] });
    expect(db.row("lead", "a-l1")!.status).toMatch(/^SKIPPED_/);
  });

  it("a replayed callCompleted does not write over a postponed lead", async () => {
    await postponed();
    db.seed("callLog", { id: "log", leadId: "a-l1", status: "FAILED", vapiCallId: "v1" });
    await callCompletedWorker({ data: { vapiCallId: "v1", callLogId: "log", leadId: "a-l1" } } as never);
    expect(db.row("lead", "a-l1")!.status).toBe("PENDING_CALL_WINDOW");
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
  beforeEach(() => {
    seed("a", { status: "COMPLETED" }, { status: "PENDING_RETRY", callAttempts: 1, nextCallAt: PAST(), interestScore: 0 });
    // Another organisation's lead that names this campaign is not this caller's.
    db.seed("lead", { id: "intruder", organizationId: "b", campaignId: "camp-a", status: "PENDING_RETRY", callAttempts: 1, nextCallAt: PAST() });
  });

  /** As calling-service leaves a lead it has dialled. */
  const dialled = async (body: Row, extra: Row = {}) => {
    await prisma.lead.update({ where: { id: body.leadId }, data: { status: "CALLED", callAttempts: 2, ...extra } });
    return ok();
  };

  const run = async () => (await api("POST", "camp-a/followups")).body;
  const done = { success: true, processed: 3, outsideHours: 0, notCalled: 0, stopped: null, running: false };

  it("stops after five calls in a row that Vapi refuses for good (CAL-307)", async () => {
    const { id: _id, ...lead } = db.row("lead", "a-l1")!;
    for (let i = 0; i < 6; i++) db.seed("lead", { ...lead, id: `more-${i}` });
    answer = reply(422, "call_rejected");
    expect(await run()).toMatchObject({ processed: 0, notCalled: 5, stopped: "refused" });
    expect(requests).toHaveLength(5);
  });

  it("names the attempt, and writes no result: the lead stays as calling-service left it", async () => {
    answer = (body) => dialled(body, body.leadId === "a-l2" ? { status: "PENDING_FOLLOWUP" } : {});
    expect(await run()).toEqual(done);
    expect(requests.map((r) => [r.leadId, r.attempt, r.runId])).toEqual(LEADS.map((l) => [`a-${l}`, 1, undefined]));
    expect(leads()).toEqual(["CALLED", "PENDING_FOLLOWUP", "CALLED"]);
    expect(db.row("lead", "intruder")!.status).toBe("PENDING_RETRY");
  });

  it("calls only leads that are due, of both kinds", async () => {
    const later = new Date(Date.now() + 60_000);
    await prisma.lead.update({ where: { id: "a-l1" }, data: { nextCallAt: later } });
    await prisma.lead.update({ where: { id: "a-l2" }, data: { status: "PENDING_FOLLOWUP", followUpAt: PAST() } });
    await prisma.lead.update({ where: { id: "a-l3" }, data: { status: "PENDING_FOLLOWUP", followUpAt: later } });
    answer = (body) => dialled(body);
    expect(await run()).toEqual({ ...done, processed: 1 });
    expect(requests.map((r) => r.leadId)).toEqual(["a-l2"]);
  });

  it("calls nobody outside the calling hours, and leaves them due", async () => {
    h.window.open = false;
    try {
      expect(await run()).toEqual({ ...done, processed: 0, outsideHours: 3 });
    } finally {
      h.window.open = true;
    }
    expect(requests).toEqual([]);
    expect(leads()).toEqual(["PENDING_RETRY", "PENDING_RETRY", "PENDING_RETRY"]);
  });

  it.each([
    [429, { error: "quota_exceeded", blocked: true }, "blocked"],
    [429, { error: "quota_exceeded" }, "quota"],
    [429, { error: "trial_call_cap_exceeded" }, "quota"],
    [503, { error: "vendor_unavailable" }, "unavailable"],
    [503, { error: "vendor_busy" }, "unavailable"],
    [503, { error: "vendor_key_unavailable" }, "unavailable"],
  ])("%s %j: stops there, and the rest stays due", async (status, body, stopped) => {
    answer = () => Response.json(body, { status });
    expect(await run()).toEqual({ ...done, processed: 0, stopped });
    expect(requests).toHaveLength(1);
    expect(leads()).toEqual(["PENDING_RETRY", "PENDING_RETRY", "PENDING_RETRY"]);
  });

  it.each([
    [409, { error: "already_handled" }, "PENDING_RETRY"],
    [422, { error: "call_rejected" }, "PENDING_RETRY"],
    [500, {}, "PENDING_RETRY"],
    [451, { error: "dnc_blocked" }, "SKIPPED_DNC"],
    [451, { error: "consent_required" }, "SKIPPED_NO_CONSENT"],
  ])("%s %j: not counted as a call, and the others are tried", async (status, body, lead) => {
    answer = () => Response.json(body, { status });
    expect(await run()).toEqual({ ...done, processed: 0, notCalled: 3 });
    expect(requests).toHaveLength(3);
    expect(leads()).toEqual([lead, lead, lead]);
  });

  it("answers after 10 seconds, before the frontend gives up, and the run goes on", async () => {
    const later = globalThis.setTimeout;
    const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      later(fn, ms === 10_000 ? 50 : ms)) as unknown as typeof setTimeout);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    answer = async (body) => {
      if (body.leadId === "a-l2") await held;
      return dialled(body);
    };
    try {
      expect(await run()).toEqual({ ...done, processed: 1, running: true });
    } finally {
      timers.mockRestore();
      release();
    }
    await vi.waitFor(() => expect(leads()).toEqual(["CALLED", "CALLED", "CALLED"]));
  });

  it("leaves out other campaigns, deleted leads and the customer's own blacklist, also from the count", async () => {
    db.seed("lead", { id: "other", organizationId: "a", campaignId: "camp-2", phone: "+15550001111", status: "PENDING_RETRY", callAttempts: 1, nextCallAt: PAST() });
    db.seed("lead", { id: "foreign", organizationId: "b", campaignId: "camp-a", phone: "+15550002222", status: "PENDING_FOLLOWUP", callAttempts: 1, followUpAt: PAST() });
    await prisma.lead.update({ where: { id: "a-l1" }, data: { deletedAt: PAST() } });
    db.seed("blacklist", { id: "x", organizationId: "a", phoneNumber: db.row("lead", "a-l3")!.phone });
    db.seed("blacklist", { id: "y", organizationId: "b", phoneNumber: db.row("lead", "a-l2")!.phone });
    expect((await api("GET", "camp-a/followups/pending")).body).toEqual({ retryCount: 1, followUpCount: 0, total: 1 });
    answer = (body) => dialled(body);
    expect(await run()).toEqual({ ...done, processed: 1 });
    expect(requests.map((r) => r.leadId)).toEqual(["a-l2"]);
  });

  it("checks the hours of the lead's state, or else of its area code", async () => {
    await prisma.lead.update({ where: { id: "a-l1" }, data: { state: "TX" } });
    h.window.states.length = 0;
    answer = (body) => dialled(body);
    await run();
    expect(h.window.states).toEqual(["TX", ...["a-l2", "a-l3"].map((id) => `area of ${db.row("lead", id)!.phone}`)]);
  });

  it("stops at the first lead when the AI caller isn't set up, and says so (CAL-294)", async () => {
    answer = reply(409, "ai_caller_not_set_up");
    expect(await run()).toEqual({ ...done, processed: 0, stopped: "not_set_up" });
    expect(requests).toHaveLength(1);
  });

  it("starts no call after a cancel during the run", async () => {
    answer = async (body) => {
      await prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "CANCELLED" } });
      return dialled(body);
    };
    expect(await run()).toEqual({ ...done, processed: 1, stopped: "cancelled" });
    expect(requests).toHaveLength(1);
  });

  it("follow-ups of a campaign that was cancelled before still run", async () => {
    await prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "CANCELLED" } });
    answer = (body) => dialled(body);
    expect(await run()).toEqual(done);
  });

  it("starts no call once shutting down", async () => {
    answer = (body) => {
      h.stop.abort();
      return dialled(body);
    };
    expect(await run()).toEqual({ ...done, processed: 1, stopped: "shutdown" });
    expect(requests).toHaveLength(1);
    expect(leads()).toEqual(["CALLED", "PENDING_RETRY", "PENDING_RETRY"]);
  });

  it("another organisation's campaign is not found", async () => {
    await prisma.campaign.update({ where: { id: "camp-a" }, data: { organizationId: "b" } });
    expect((await api("POST", "camp-a/followups")).status).toBe(404);
    expect(requests).toEqual([]);
  });
});

describe("GET /campaigns/:id", () => {
  it("doesn't show our own note of an outreach call as its summary (CAL-280)", async () => {
    seed();
    db.seed("callLog", { id: "c1", leadId: "a-l1", summary: "__outreach_recipient__:r1\nprompt: x" }, { id: "c2", leadId: "a-l1", summary: "They want a demo." });
    const { body } = await api("GET", "camp-a");
    expect(body.leads.find((l: Row) => l.id === "a-l1").calls.map((c: Row) => c.summary)).toEqual([null, "They want a demo."]);
  });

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

describe("PATCH /campaigns/:id/followup-settings", () => {
  const patch = (body: Row, id = "camp-a") => api("PATCH", `${id}/followup-settings`, "a", body);
  beforeEach(() => seed("a", { maxRetryAttempts: 3, retryDelayHours: 24, followUpDelayDays: 3 }));

  it("stores what is given and leaves the rest", async () => {
    expect((await patch({ maxRetryAttempts: 0, retryDelayHours: 168 })).status).toBe(200);
    expect(db.row("campaign", "camp-a")).toMatchObject({ maxRetryAttempts: 0, retryDelayHours: 168, followUpDelayDays: 3 });
  });
  it("stores nothing but the settings", async () => {
    expect((await patch({ maxRetryAttempts: 1, organizationId: "b", status: "RUNNING", jobId: "x", name: "y" })).status).toBe(200);
    expect(db.row("campaign", "camp-a")).toMatchObject({ maxRetryAttempts: 1, organizationId: "a", jobId: "run-1" });
    expect(db.row("campaign", "camp-a")).not.toHaveProperty("name");
  });
  it.each([
    { maxRetryAttempts: 11 }, { maxRetryAttempts: -1 }, { maxRetryAttempts: "9" }, { maxRetryAttempts: null },
    { retryDelayHours: 0 }, { retryDelayHours: 169 }, { retryDelayHours: 1.5 }, { followUpDelayDays: 91 }, { followUpDelayDays: {} },
  ])("refuses %j", async (body) => {
    expect((await patch({ followUpDelayDays: 9, ...body })).status).toBe(400);
    expect(db.row("campaign", "camp-a")).toMatchObject({ maxRetryAttempts: 3, retryDelayHours: 24, followUpDelayDays: 3 });
  });
  it("another organisation's campaign is not found", async () => {
    seed("b");
    expect((await patch({ maxRetryAttempts: 1 }, "camp-b")).status).toBe(404);
  });
});

describe("callCompleted after a no-answer", () => {
  async function finished(attempt: number | null, lead: Row = {}, campaign: Row = {}) {
    seed("a", { maxRetryAttempts: 3, retryDelayHours: 24, ...campaign }, { status: "CALLED", callAttempts: 2, ...lead });
    db.seed("callLog", { id: "log", leadId: "a-l1", status: "NO_ANSWER", vapiCallId: "v1" });
    if (attempt !== null) {
      db.seed("contactAttempt", { id: "att", organizationId: "a", leadId: "a-l1", vendorId: "v1", stepKey: `lead:a-l1:${attempt}`, campaignId: "camp-a", channel: "CALL", state: "ACCEPTED", destination: "+1555al1" });
    }
    await callCompletedWorker({ data: { vapiCallId: "v1", callLogId: "log", leadId: "a-l1" } } as never);
    return db.row("lead", "a-l1")!.status;
  }

  it("re-arms the lead for its latest attempt", async () => {
    expect(await finished(2)).toBe("PENDING_RETRY");
  });
  it("is due after the campaign's delay, so Start doesn't call again at once", async () => {
    const before = Date.now();
    await finished(2, {}, { retryDelayHours: 5 });
    const due = db.row("lead", "a-l1")!.nextCallAt.getTime() - before;
    expect(due).toBeGreaterThanOrEqual(5 * 3_600_000);
    expect(due).toBeLessThan(5 * 3_600_000 + 5_000);
  });
  it.each([
    [0, 1, "CALLED"],
    [1, 1, "PENDING_RETRY"],
    [1, 2, "CALLED"],
    [3, 3, "PENDING_RETRY"],
    [3, 4, "CALLED"],
  ])("at most %i retries: after call %i the lead is %s", async (maxRetryAttempts, callAttempts, status) => {
    expect(await finished(callAttempts, { callAttempts }, { maxRetryAttempts })).toBe(status);
  });
  it.each([1, null])("a replayed job (attempt %s) re-arms nothing", async (attempt) => {
    expect(await finished(attempt)).toBe("CALLED");
  });
  it("keeps a re-arm the user made", async () => {
    expect(await finished(2, { status: "PENDING_FOLLOWUP" })).toBe("PENDING_FOLLOWUP");
  });
});
