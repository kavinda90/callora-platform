/**
 * CAL-124 — campaign-service starts nothing for a blocked organisation
 * (PAST_DUE, SUSPENDED, CANCELED): no dial, no requeue, no Gemini.
 *
 * Real workers, route and shared quota code on a fake database that honours
 * query filters. `fetch` stands in for calling-service and charges each dial
 * with the real `meterAndCharge`, as `vapi.initiateCall` does.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { DelayedError } from "bullmq";
import { prisma } from "@callora/shared";
import { createApp } from "../app.js";
import { campaignCallsWorker } from "../workers/index.js";
import { coachingDigestWorker } from "../workers/coachingDigestWorker.js";
import { scorecardWorker } from "../workers/scorecardWorker.js";
import { pauseCampaign } from "../workers/campaignWorker.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.VAPI_PRIVATE_KEY = "test-vapi-key";
  process.env.VAPI_PHONE_NUMBER_ID = "test-phone-id";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.NOTIFICATION_SERVICE_URL = "http://notification.test";
  process.env.COACHING_MIN_CALLS = "1";
  const slots = new Map<string, Set<string>>();
  /** The slot sets: org key → jobs holding one. */
  const members = (key: string) => {
    if (!slots.has(key)) slots.set(key, new Set());
    return slots.get(key)!;
  };
  function withCampaignOrganization(fake: any) {
    return new Proxy(fake, {
      get(target, prop: string) {
        const delegate = target[prop];
        if (prop !== "campaign") return delegate;
        return new Proxy(delegate, {
          get(_t, op: string) {
            if (op !== "findUnique") return delegate[op];
            return async ({ include, ...args }: any) => {
              const row = await delegate.findUnique(args);
              if (!row || !include?.organization) return row;
              return { ...row, organization: await target.organization.findUnique({ where: { id: row.organizationId } }) };
            };
          },
        });
      },
    });
  }
  return {
    withCampaignOrganization,
    slots,
    queueAdd: vi.fn(async (..._a: unknown[]) => ({ id: "job-1" })),
    redis: {
      zrem: async (key: string, id: string) => Number(members(key).delete(id)),
      multi: () => {
        let key = "";
        return {
          zremrangebyscore: () => undefined,
          zadd: (k: string, _at: number, id: string) => void members((key = k)).add(id),
          zcard: () => undefined,
          pexpire: () => undefined,
          exec: async () => [[null, 0], [null, 1], [null, members(key).size], [null, 1]],
        };
      },
    },
    gemini: vi.fn(async (input: unknown) => ({
      response: {
        text: () =>
          JSON.stringify(input).includes("sales coach")
            ? JSON.stringify({ headline: "h", summary: "s", insights: [{ kind: "ACTION_ITEM", title: "t", body: "b" }] })
            : JSON.stringify({ score: 60, pacingScore: 60, interruptionScore: 60, objectionScore: 60, confirmationScore: 60, followThroughScore: 60, critique: "c" }),
      },
    })),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    assertWithinQuota: quota.assertWithinQuota,
    meterAndCharge: quota.meterAndCharge,
    // The fake has no campaign → organization relation, which the worker and
    // "Start Calls" load.
    prisma: h.withCampaignOrganization((await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb()),
    getSecret: async () => "dummy",
  };
});
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("bullmq", () => ({
  DelayedError: class DelayedError extends Error {},
  Queue: class {},
  Worker: class {
    constructor(_name: string, readonly processor: (job: unknown) => Promise<unknown>) {}
    on() {
      return this;
    }
  },
}));
vi.mock("../lib/queue.js", () => ({
  redisConnection: h.redis,
  callQueue: { add: h.queueAdd },
  publishCampaignProgress: async () => undefined,
}));
vi.mock("../lib/tcpaSeed.js", () => ({ ensureCallWindowDefaults: async () => ({ seeded: 0 }) }));
vi.mock("../lib/callWindow.js", () => ({
  isWithinAllowedWindow: () => true,
  nextAllowedWindow: () => new Date(Date.now() + 60_000),
  callStates: () => [null],
}));

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const BLOCKED = ["PAST_DUE", "SUSPENDED", "CANCELED"];
const ALLOWED = ["ACTIVE", "TRIAL", "PAUSED_NO_CREDIT"];
const DAY = 86_400_000;

const setStatus = (id: string, status: string) => prisma.organization.update({ where: { id }, data: { status: status as never } });

const realFetch = globalThis.fetch;
const dials: string[] = [];
const emails: string[] = [];
/** Runs as a dial reaches calling-service, before it reads the status. */
let onDial: (n: number) => unknown = () => undefined;
let requests = 0;
vi.stubGlobal("fetch", async (url: any, init?: any) => {
  const body = JSON.parse(init?.body ?? "{}");
  if (String(url).endsWith("/internal/send-email")) {
    emails.push(body.to);
    return Response.json({ ok: true });
  }
  await onDial(++requests);
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  try {
    await quota.meterAndCharge(body.organizationId, "VAPI_CALL", 1);
  } catch (err) {
    return Response.json({ error: "QUOTA_EXCEEDED", blocked: (err as { blocked?: boolean }).blocked }, { status: 429 });
  }
  dials.push(body.leadId);
  // As the claim in calling-service leaves the lead.
  await prisma.lead.update({ where: { id: body.leadId }, data: { status: "CALLED", callAttempts: { increment: 1 } } });
  return Response.json({ callLogId: `cl-${body.leadId}`, vapiCallId: `vapi-${body.leadId}` });
});

const consoleSpies = (["log", "warn", "error", "info"] as const).map((m) =>
  vi.spyOn(console, m).mockImplementation(() => undefined),
);
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
beforeAll(() => {
  server = createApp().listen(0);
});
afterAll(() => {
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  h.slots.clear();
  h.queueAdd.mockClear();
  moveToDelayed.mockClear();
  h.gemini.mockClear();
  dials.length = 0;
  emails.length = 0;
  requests = 0;
  onDial = () => undefined;
  consoleSpies.forEach((s) => s.mockClear());
});

function seedOrg(id: string, status: string) {
  db.seed("organization", { id, status, gdprDeletedAt: null, obFirstCallAt: null });
  db.seed("plan", { id: `plan-${id}`, monthlyCallQuota: 100, monthlyLeadQuota: 100, maxCallsPerMonth: 100 });
  db.seed("subscription", { id: `sub-${id}`, organizationId: id, planId: `plan-${id}`, status: "ACTIVE" });
  db.seed("user", { id: `u-${id}`, organizationId: id, role: "ADMIN", email: `owner@customer-${id}.test`, name: "Owner", tokenVersion: 0, emailVerified: true, createdAt: new Date(),
    // For the session check of "Start Calls": the fake has no user → organization relation.
    organization: { status: "ACTIVE", gdprDeletedAt: null } });
}

const leadIds = (org: string) => [1, 2, 3, 4, 5].map((n) => `${org}-lead-${n}`);

function seedCampaign(org: string, status = "RUNNING") {
  db.seed("campaign", { id: `camp-${org}`, organizationId: org, status, jobId: `run-${org}` });
  for (const id of leadIds(org)) {
    db.seed("lead", { id, organizationId: org, campaignId: `camp-${org}`, businessName: id, phone: `+1555${id}`, status: "NEW", callAttempts: 0, consentGiven: true, bestCallHourLocal: null, bestCallDow: null });
  }
}

const moveToDelayed = vi.fn(async (..._a: unknown[]) => undefined);
const runJob = (org: string, ids = leadIds(org), jobId = `run-${org}`) =>
  (campaignCallsWorker as unknown as { processor: (job: unknown) => Promise<unknown> }).processor({
    id: jobId,
    name: "processCampaignCalls",
    data: { campaignId: `camp-${org}`, organizationId: org, leadIds: ids },
    updateProgress: async () => undefined,
    updateData: async () => undefined,
    moveToDelayed,
  });
const takeSlots = (org: string) => h.slots.set(`callora:slots:${org}`, new Set(["other-1", "other-2"]));
const slotsTaken = (org: string) => h.slots.get(`callora:slots:${org}`)?.size ?? 0;
const cancel = (org: string) => prisma.campaign.update({ where: { id: `camp-${org}` }, data: { status: "CANCELLED" } });

const campaignStatus = (org: string) => db.row("campaign", `camp-${org}`)!.status;
const leadStatuses = (org: string) => leadIds(org).map((id) => db.row("lead", id)!.status);
const callsUsed = (org: string) => db.rows("usageRecord").find((r) => r.organizationId === org)?.callsMade ?? 0;
const audits = () => db.rows("auditLog");
const pauseAudit = (org: string) => ({
  id: expect.any(String),
  createdAt: expect.any(Date),
  actorType: "SYSTEM",
  actorId: "campaign-worker",
  organizationId: org,
  targetOrganizationId: org,
  action: "WORK_PAUSED_ORG_BLOCKED",
  entity: "Campaign",
  entityId: `camp-${org}`,
});

/** "Start Calls" through the real route. */
async function start(org: string) {
  const token = jwt.sign({ userId: `u-${org}`, organizationId: org, role: "ADMIN", tokenVersion: 0 }, process.env.NEXTAUTH_SECRET!);
  return realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/campaigns/camp-${org}/call`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
}

describe.each(BLOCKED)("call campaign, %s", (status) => {
  it("blocked before pickup: no dial, paused, one audit row, no usage", async () => {
    seedOrg("a", status);
    seedCampaign("a");

    await expect(runJob("a")).resolves.toEqual({ status: "PAUSED_QUOTA", processed: 0 });

    expect(requests).toBe(0);
    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
    expect(leadStatuses("a")).toEqual(Array(5).fill("NEW"));
    expect(audits()).toEqual([pauseAudit("a")]);
    expect(db.rows("usageRecord")).toEqual([]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("is not queued again with every slot taken", async () => {
    seedOrg("a", status);
    seedCampaign("a");
    takeSlots("a");

    await runJob("a");

    expect(moveToDelayed).not.toHaveBeenCalled();
    expect(slotsTaken("a")).toBe(2);
    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
  });

  it("two jobs of one campaign write one audit row", async () => {
    seedOrg("a", status);
    seedCampaign("a");

    await runJob("a");
    await runJob("a");

    expect(audits()).toEqual([pauseAudit("a")]);
  });

  it("blocked before the third of five leads: two calls, three leads untouched", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    // The block lands after the second dial was charged.
    let reads = 0;
    onDial = () => {
      // After the second dial is charged and before the third lead's checks.
      if (++reads === 2) db.after("campaign", "findFirst", () => void setStatus("a", status));
    };

    await expect(runJob("a")).resolves.toEqual({ status: "PAUSED_QUOTA", processed: 2 });

    expect(requests).toBe(2);
    expect(dials).toEqual(["a-lead-1", "a-lead-2"]);
    expect(leadStatuses("a")).toEqual(["CALLED", "CALLED", "NEW", "NEW", "NEW"]);
    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
    expect(callsUsed("a")).toBe(2);
    expect(audits()).toEqual([pauseAudit("a")]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("blocked only at calling-service (429): paused, audited, the lead not FAILED", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    onDial = async (n) => {
      if (n === 3) await setStatus("a", status);
    };

    await expect(runJob("a")).resolves.toEqual({ status: "PAUSED_QUOTA", processed: 2 });

    expect(requests).toBe(3);
    expect(dials).toEqual(["a-lead-1", "a-lead-2"]);
    expect(leadStatuses("a")).toEqual(["CALLED", "CALLED", "NEW", "NEW", "NEW"]);
    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
    expect(callsUsed("a")).toBe(2);
    expect(audits()).toEqual([pauseAudit("a")]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("a campaign cancelled before pickup stays CANCELLED", async () => {
    seedOrg("a", status);
    seedCampaign("a", "CANCELLED");

    await runJob("a");

    expect(requests).toBe(0);
    expect(campaignStatus("a")).toBe("CANCELLED");
    expect(audits()).toEqual([]);
  });

  it("cancelled in the queue and blocked right after pickup: CANCELLED, not paused", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a", "CANCELLED");
    // The block lands once the check before the slot has read the status.
    db.after("organization", "findMany", () => void setStatus("a", status));

    await expect(runJob("a")).resolves.toEqual({ status: "CANCELLED", processed: 0 });

    expect(requests).toBe(0);
    expect(campaignStatus("a")).toBe("CANCELLED");
    expect(audits()).toEqual([]);
  });

  it("cancelled and blocked between two leads: CANCELLED, not paused", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    // Cancelled during the first dial; the block lands once that dial is charged,
    // as the second lead's run check reads the campaign.
    onDial = async () => {
      await cancel("a");
      db.after("campaign", "findFirst", () => void setStatus("a", status));
    };

    await expect(runJob("a")).resolves.toEqual({ status: "CANCELLED", processed: 1 });

    expect(campaignStatus("a")).toBe("CANCELLED");
    expect(audits()).toEqual([]);
  });

  it("cancelled during the dial that is refused: stays CANCELLED", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    onDial = async () => {
      await prisma.campaign.update({ where: { id: "camp-a" }, data: { status: "CANCELLED" } });
      await setStatus("a", status);
    };

    await runJob("a");

    expect(dials).toEqual([]);
    expect(campaignStatus("a")).toBe("CANCELLED");
    expect(audits()).toEqual([]);
  });

  it("after ACTIVE nothing dials until Start, which takes exactly the other three", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    onDial = async (n) => {
      if (n === 3) await setStatus("a", status);
    };
    await runJob("a");
    onDial = () => undefined;
    dials.length = 0;

    await setStatus("a", "ACTIVE");
    expect(h.queueAdd).not.toHaveBeenCalled();

    expect((await start("a")).status).toBe(200);
    const [, data, options] = h.queueAdd.mock.calls[0] as unknown as [string, { leadIds: string[] }, { jobId: string }];
    expect(data.leadIds).toEqual(["a-lead-3", "a-lead-4", "a-lead-5"]);
    await runJob("a", data.leadIds, options.jobId);

    expect(dials).toEqual(["a-lead-3", "a-lead-4", "a-lead-5"]);
    expect(campaignStatus("a")).toBe("COMPLETED");
  });

  it("leaves another organisation's campaign running", async () => {
    seedOrg("a", "ACTIVE");
    seedOrg("b", status);
    seedCampaign("a");
    seedCampaign("b");

    await runJob("b");
    await runJob("a");

    expect(dials).toEqual(leadIds("a"));
    expect(campaignStatus("a")).toBe("COMPLETED");
    expect(campaignStatus("b")).toBe("PAUSED_QUOTA");
    expect(leadStatuses("b")).toEqual(Array(5).fill("NEW"));
    expect(audits()).toEqual([pauseAudit("b")]);
  });
});

describe.each(ALLOWED)("call campaign, control %s", (status) => {
  it("dials all five", async () => {
    seedOrg("a", status);
    seedCampaign("a");

    await expect(runJob("a")).resolves.toEqual({ status: "COMPLETED", processed: 5 });

    expect(dials).toEqual(leadIds("a"));
    expect(callsUsed("a")).toBe(5);
    expect(audits()).toEqual([]);
  });

  it("is queued again when every slot is taken", async () => {
    seedOrg("a", status);
    seedCampaign("a");
    takeSlots("a");

    await expect(runJob("a")).rejects.toThrow(DelayedError);

    // The same job comes back; no second one is queued.
    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(requests).toBe(0);
  });
});

describe("call campaign, status unreadable", () => {
  it("hands the job back without dialling, queuing or taking a slot", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a");
    db.failOnce("organization", "findMany");

    await expect(runJob("a")).rejects.toThrow(DelayedError);

    expect(moveToDelayed).toHaveBeenCalledTimes(1);
    expect(requests).toBe(0);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(h.slots.size).toBe(0);
    expect(leadStatuses("a")).toEqual(Array(5).fill("NEW"));
  });
});

function seedCalls(org: string, count: number, createdAt = new Date(Date.now() - 60_000)) {
  db.seed("lead", { id: `lead-${org}`, organizationId: org, assignedToId: null, businessName: "Biz", status: "CALLED" });
  for (let n = 1; n <= count; n++) {
    db.seed("callLog", { id: `call-${org}-${n}`, leadId: `lead-${org}`, status: "COMPLETED", transcript: "Customer: yes", duration: 90, createdAt });
  }
}
const scoredCalls = () => db.rows("callScorecard").map((r) => r.callLogId);

describe.each(BLOCKED)("daily scorecard, %s", (status) => {
  it("500 blocked calls don't hide another customer's", async () => {
    seedOrg("a", status);
    seedOrg("b", "ACTIVE");
    seedCalls("a", 500);
    seedCalls("b", 1);

    await expect(scorecardWorker({} as never)).resolves.toMatchObject({ scored: 1 });

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(scoredCalls()).toEqual(["call-b-1"]);
  });

  it("blocked during the run: no further transcript goes to Gemini", async () => {
    seedOrg("a", "ACTIVE");
    seedCalls("a", 3);
    const real = h.gemini.getMockImplementation()!;
    h.gemini.mockImplementationOnce(async (input: unknown) => {
      await setStatus("a", status);
      return real(input);
    });

    await scorecardWorker({} as never);

    expect(h.gemini).toHaveBeenCalledTimes(1);
  });
});

describe.each(ALLOWED)("daily scorecard, control %s", (status) => {
  it("scores the calls", async () => {
    seedOrg("a", status);
    seedCalls("a", 2);

    await scorecardWorker({} as never);

    expect(scoredCalls()).toEqual(["call-a-1", "call-a-2"]);
  });
});

/** Last week's calls, with one user who qualifies for their own digest. */
function seedCoaching(org: string, status: string) {
  const lastWeek = new Date(Date.now() - (((new Date().getUTCDay() + 6) % 7) + 7) * DAY);
  lastWeek.setUTCHours(12, 0, 0, 0);
  seedOrg(org, status);
  // Alone, they would only get the team's report (CAL-318).
  db.seed("user", { id: `colleague-${org}`, organizationId: org, role: "MEMBER", email: `colleague@customer-${org}.test`, name: "C", createdAt: new Date() });
  seedCalls(org, 1, lastWeek);
  return prisma.lead.update({ where: { id: `lead-${org}` }, data: { assignedToId: `u-${org}` } });
}
const userRows = (_sql: string, values: unknown[]) => [{ user_id: `u-${values[0]}` }];

describe.each(BLOCKED)("weekly coaching digest, %s", (status) => {
  it("blocked before the run: no analysis or email, the other customer gets both", async () => {
    await seedCoaching("a", status);
    await seedCoaching("b", "ACTIVE");
    db.onRaw(userRows);

    await coachingDigestWorker({} as never);

    expect(db.rows("coachingDigest").map((r) => r.organizationId)).toEqual(["b", "b"]);
    expect(emails).toEqual(["owner@customer-b.test", "owner@customer-b.test"]);
  });

  it("blocked after the list was loaded: nothing for that organisation", async () => {
    await seedCoaching("a", "ACTIVE");
    // Runs between the list of organisations and the first digest.
    db.onRaw((sql, values) => {
      void setStatus("a", status);
      return userRows(sql, values);
    });

    await coachingDigestWorker({} as never);

    expect(h.gemini).not.toHaveBeenCalled();
    expect(emails).toEqual([]);
  });

  it("blocked after a user's digest: no organisation digest", async () => {
    await seedCoaching("a", "ACTIVE");
    db.onRaw(userRows);
    const real = h.gemini.getMockImplementation()!;
    h.gemini.mockImplementationOnce(async (input: unknown) => {
      await setStatus("a", status);
      return real(input);
    });

    await coachingDigestWorker({} as never);

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(db.rows("coachingDigest")).toHaveLength(1);
  });
});

// PAUSED_NO_CREDIT is not on the digest's list of organisations, before or after CAL-124.
describe.each(["ACTIVE", "TRIAL"])("weekly coaching digest, control %s", (status) => {
  it("analyses and emails the user and the organisation", async () => {
    await seedCoaching("a", status);
    db.onRaw(userRows);

    await coachingDigestWorker({} as never);

    expect(h.gemini).toHaveBeenCalledTimes(2);
    expect(emails).toHaveLength(2);
  });

  it("a lead wrongly assigned to another customer's user: that user gets no email (CAL-120)", async () => {
    await seedCoaching("a", status);
    seedOrg("b", "CANCELED");
    await prisma.lead.update({ where: { id: "lead-a" }, data: { assignedToId: "u-b" } });
    const sql: string[] = [];
    db.onRaw((text) => (sql.push(text), [{ user_id: "u-b" }]));

    await coachingDigestWorker({} as never);

    expect(emails).toEqual(["owner@customer-a.test"]);
    // The list itself leaves them out, so that no digest is made and paid for.
    expect(sql.join()).toMatch(/JOIN "User" u ON u\.id = l\."assignedToId" AND u\."organizationId" = l\."organizationId"/);
  });
});

describe("pauseCampaign", () => {
  it("leaves another organisation's campaign alone", async () => {
    seedCampaign("a");
    await pauseCampaign("camp-a", "b", "WORK_PAUSED_ORG_BLOCKED");
    expect(campaignStatus("a")).toBe("RUNNING");
    expect(audits()).toEqual([]);
  });

  it("stands when the audit row can't be written", async () => {
    seedCampaign("a");
    db.failOnce("auditLog", "create");
    await expect(pauseCampaign("camp-a", "a", "WORK_PAUSED_ORG_BLOCKED")).resolves.toBeUndefined();
    expect(campaignStatus("a")).toBe("PAUSED_QUOTA");
  });
});

describe("Start, with no consent on record (CAL-069)", () => {
  it("is refused while no lead has it: every lead stays as it is", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a", "DRAFT");
    await prisma.lead.updateMany({ where: { organizationId: "a" }, data: { consentGiven: false } });
    const res = await start("a");
    expect([res.status, await res.json()]).toEqual([409, { error: "no_consent", explanation: expect.any(String) }]);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(campaignStatus("a")).toBe("DRAFT");
    expect(leadStatuses("a")).toEqual(Array(5).fill("NEW"));
  });

  it("starts as soon as one has it", async () => {
    seedOrg("a", "ACTIVE");
    seedCampaign("a", "DRAFT");
    await prisma.lead.updateMany({ where: { organizationId: "a" }, data: { consentGiven: false } });
    await prisma.lead.update({ where: { id: leadIds("a")[0] }, data: { consentGiven: true } });
    expect((await start("a")).status).toBe(200);
  });
});
