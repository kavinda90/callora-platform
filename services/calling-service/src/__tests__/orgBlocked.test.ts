/**
 * CAL-124 test 3: an overdue, suspended or cancelled organisation dials nobody,
 * buys no number, sends no follow-up email and makes no background vendor
 * request, while a call already placed is stored and a spoken opt-out is obeyed.
 * Every refusal has a control with the same input. Real shared quota on the fake
 * database; every vendor request is recorded.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import express from "express";

const h = vi.hoisted(() => {
  process.env.VAPI_WEBHOOK_SECRET = "closed-org-webhook-secret";
  return {
    /** Outgoing requests to any vendor or other service. */
    vendor: [] as string[],
    pending: [] as Promise<unknown>[],
    queueAdd: vi.fn(async (..._a: unknown[]) => ({})),
    axios: { request: vi.fn(), post: vi.fn(), get: vi.fn(), delete: vi.fn() },
    gemini: vi.fn(),
    job: undefined as undefined | ((job: unknown) => Promise<unknown>),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const errors = await vi.importActual<any>("../../../../shared/src/errors");
  const limits = await vi.importActual<any>("../../../../shared/src/quota/gemini");
  const claims = await vi.importActual<any>("../../../../shared/src/claims/index");
  const { fakeOrgDb } = await vi.importActual<any>("../../../../tests/_helpers/fake-org-db");
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => logger };
  return {
    ...(await (await import("./helpers/realPhone")).realPhone()),
    ...quota,
    ...limits,
    // CAL-174's limits are tested in geminiLimits.test.ts; here every request is allowed.
    reserveSpend: async () => null,
    releaseSpend: async () => undefined,
    reserveGemini: async () => ({ next: async () => undefined, record: async () => undefined }),
    ...claims,
    internalHeaders: (await vi.importActual<any>("../../../../shared/src/internal")).internalHeaders,
    giveUp: new AbortController().signal,
    ...errors,
    prisma: fakeOrgDb(),
    logger,
    watchWorker: () => undefined,
    setCircuitBreakerState: () => undefined,
    timeVendorCall: (_v: string, _o: string, fn: () => unknown) => fn(),
    withSpan: (...a: unknown[]) => (a[a.length - 1] as () => unknown)(),
  };
});
vi.mock("axios", () => ({ default: h.axios }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini, embedContent: async () => ({ embedding: { values: [0.1] } }) };
    }
  },
}));
const buying = vi.hoisted(() => ({ NUMBER_PURCHASES_ENABLED: true }));
vi.mock("../lib/numberPurchases.js", () => buying);
vi.mock("../config.js", async () => {
  const { TWILIO } = await import("./helpers/numberVendors");
  return { getServiceSecret: async (name: string) => TWILIO[name] ?? "test-key" };
});
vi.mock("../lib/queue.js", () => ({ callQueue: { add: h.queueAdd }, redisConnection: {} }));
vi.mock("../lib/numberQueue.js", () => ({ numbersQueue: { add: vi.fn() } }));
vi.mock("bullmq", async () => ({
  ...(await vi.importActual<object>("bullmq")),
  Worker: class {
    constructor(_queue: string, run: (job: unknown) => Promise<unknown>) {
      h.job = run;
    }
  },
}));
// The webhook doesn't wait for the turn handler; keep its promise so the test can.
vi.mock("../services/callSignals.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../services/callSignals")>();
  return {
    ...real,
    handleTranscriptTurn: (ev: Parameters<typeof real.handleTranscriptTurn>[0]) => {
      const p = real.handleTranscriptTurn(ev);
      h.pending.push(p.catch(() => undefined));
      return p;
    },
  };
});

import { UnrecoverableError } from "bullmq";
import { prisma } from "@callora/shared";
import { serve } from "./helpers/closedOrg";
import { BUYING, numberVendors } from "./helpers/numberVendors";
import internalRouter from "../routes/internal.js";
import webhookRouter from "../routes/webhook.js";
import { handleBookMeeting } from "../services/callTools.js";
import { provisionDedicated, releaseForOrg, rotatePoolNumber } from "../services/numberProvisioner.js";
import { runReputationCheck } from "../services/numberReputation.js";
import { runShadow } from "../services/promptShadow.js";
import { numbersQueue } from "../lib/numberQueue.js";
import { scheduleWeeklyPoolRotation, startNumbersWorker } from "../workers/numbersWorker.js";

// CAL-174's limits are tested in geminiLimits.test.ts; this budget allows every request.
const anyBudget = { next: async () => {}, record: async () => {} } as unknown as Parameters<typeof runShadow>[1];

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
  onRaw(fn: (sql: string) => unknown): void;
  after(model: string, op: string, fn: () => void): void;
  organization: { update(args: Row): Promise<unknown> };
  plan: { update(args: Row): Promise<unknown> };
}
const db = prisma as unknown as FakeDb;

const BLOCKED = ["PAST_DUE", "SUSPENDED", "CANCELED"];
const ALLOWED = ["ACTIVE", "TRIAL", "PAUSED_NO_CREDIT"];
const ORG = "org-a";
const PHONE = "+14155552671";
const DIAL = "post https://api.vapi.ai/call";
const END_CALL = "post https://ws.aws-us-west-2.vapi.ai/call-1/control";

const setStatus = (status: string) => void db.organization.update({ where: { id: ORG }, data: { status } });
const usage = () => db.rows("usageRecord").reduce((n, r) => n + r.callsMade, 0);

let app: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  app = await serve((a) => {
    a.use("/api/vapi", webhookRouter); // raw body: before the JSON parser
    a.use(express.json());
    a.use("/internal", internalRouter);
  });
  startNumbersWorker();
});
afterAll(() => app.close());

beforeEach(() => {
  delete process.env.INTERNAL_SERVICE_TOKEN;
  delete process.env.NUMBER_PROVISIONING_MODE;
  process.env.DNC_HASH_PEPPER = "test-pepper";
  h.vendor.length = 0;
  h.pending.length = 0;
  h.queueAdd.mockClear();
  h.axios.post.mockReset().mockImplementation(async (url: string) => {
    h.vendor.push(`post ${url}`);
    if (url.endsWith("/phone-number")) return { data: { id: "vapi-num-new", number: "+14155550123" } };
    return { data: { id: "vapi-call-new" } };
  });
  h.axios.delete.mockReset().mockImplementation(async (url: string) => {
    h.vendor.push(`delete ${url}`);
    return { data: {} };
  });
  h.gemini.mockReset().mockImplementation(async () => {
    h.vendor.push("gemini");
    return { response: { text: () => '{"estOutcome":"BOOKED","reason":"r"}' } };
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => {
      h.vendor.push(`fetch ${String(url)}`);
      return new Response("{}", { status: 200 });
    })
  );
  for (const level of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }

  db.reset();
  db.seed("plan", { id: "plan-1", tier: "PRO", monthlyCallQuota: 1000, maxCallsPerMonth: 1000 });
  db.seed("organization", {
    id: ORG,
    name: "Acme",
    status: "ACTIVE",
    gdprDeletedAt: null,
    sandboxMode: false,
    aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful.",
  });
  db.seed("subscription", { id: "sub-a", organizationId: ORG, planId: "plan-1" });
  db.seed("contact", { id: "contact-1", organizationId: ORG, email: "p@prospect.test" });
  db.seed("campaign", { id: "camp-1", organizationId: ORG, name: "Plumbers" });
  // The claim's campaign row lock is raw SQL.
  db.onRaw((sql) => (sql.includes('FROM "Campaign"') ? db.rows("campaign").filter((c) => c.id === "camp-1") : []));
  db.seed("lead", {
    status: "NEW",
    callAttempts: 0,
    id: "lead-1",
    organizationId: ORG,
    campaignId: "camp-1",
    contactId: "contact-1",
    businessName: "Biz",
    phone: PHONE,
    industry: null,
    consentGiven: true,
    doNotCall: false,
  });
  db.seed("localPresenceNumber", {
    id: "lp-1",
    organizationId: ORG,
    areaCode: "415",
    status: "ACTIVE",
    vapiPhoneNumberId: "vapi-num-local",
    e164: "+14155550199",
    callsLast30d: 0,
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ROUTES: [string, Record<string, unknown>][] = [
  ["/internal/call", { leadId: "lead-1", organizationId: ORG, aiCallerCompany: "Acme", aiSystemPrompt: "Be helpful." }],
  ["/internal/outreach-call", { organizationId: ORG, phone: PHONE, source: { kind: "outreach", recipientId: "r1", sequenceId: "seq-1", step: 0 } }],
];

describe.each(ROUTES)("POST %s", (path, body) => {
  describe.each([
    ["live", false],
    ["sandbox", true],
  ])("%s", (_mode, sandbox) => {
    beforeEach(async () => {
      await db.organization.update({ where: { id: ORG }, data: { sandboxMode: sandbox } });
      db.writes.length = 0;
      // The sandbox simulator waits 30 s; keep it from outliving the test.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
    });

    it.each(BLOCKED)("%s: 429 with blocked, no request, no unit, nothing written", async (status) => {
      setStatus(status);
      db.writes.length = 0;
      const res = await app.post(path, body);
      expect(res.status).toBe(429);
      expect(res.body).toMatchObject({ error: "quota_exceeded", blocked: true });
      expect(h.vendor).toEqual([]);
      expect(db.writes).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(ALLOWED)("control %s: the call is placed", async (status) => {
      setStatus(status);
      const res = await app.post(path, body);
      expect(res.status).toBe(200);
      expect(h.vendor).toEqual(sandbox ? [] : [DIAL]);
      expect(usage()).toBe(sandbox ? 0 : 1);
      expect(db.writes).toContain("callLog.upsert");
    });
  });

  it.each(BLOCKED)("%s between the first check and the meter: no request and no unit", async (status) => {
    // The local number is picked last before the charge.
    db.after("localPresenceNumber", "findFirst", () => setStatus(status));
    const res = await app.post(path, body);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: "quota_exceeded", blocked: true });
    expect(h.vendor).toEqual([]);
    expect(usage()).toBe(0);
    expect(db.writes).not.toContain("callLog.upsert");
  });

  it("a plan limit is a 429 without blocked", async () => {
    await db.plan.update({ where: { id: "plan-1" }, data: { monthlyCallQuota: 0, maxCallsPerMonth: 0 } });
    const res = await app.post(path, body);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe("quota_exceeded");
    expect(res.body).not.toHaveProperty("blocked");
  });

  it("a failed status lookup stops the dial", async () => {
    db.failOnce("organization", "findMany");
    const res = await app.post(path, body);
    expect(res.status).toBe(500);
    expect(h.vendor).toEqual([]);
    expect(db.writes).toEqual([]);
  });
});

describe("/internal/outreach-call stub records", () => {
  const body = { organizationId: ORG, phone: "+14155553000", source: { kind: "outreach", sequenceId: "seq-1", step: 0 } };

  it.each(BLOCKED)("%s: no stub campaign and no stub lead", async (status) => {
    setStatus(status);
    await app.post("/internal/outreach-call", body);
    expect(db.rows("campaign").map((c) => c.id)).toEqual(["camp-1"]);
    expect(db.rows("lead").map((l) => l.id)).toEqual(["lead-1"]);
  });

  it.each(ALLOWED)("control %s: both are created", async (status) => {
    setStatus(status);
    await app.post("/internal/outreach-call", body);
    expect(db.rows("campaign")).toHaveLength(2);
    expect(db.rows("lead")).toHaveLength(2);
  });

  it("deleted: the same 429, with blocked", async () => {
    await db.organization.update({ where: { id: ORG }, data: { gdprDeletedAt: new Date() } });
    const res = await app.post("/internal/outreach-call", body);
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: "quota_exceeded", message: "Organization is closed", blocked: true });
    expect(db.rows("lead")).toHaveLength(1);
  });
});

describe("number purchase", () => {
  let numbers: ReturnType<typeof numberVendors>;
  beforeEach(() => {
    numbers = numberVendors((request) => h.vendor.push(request));
    for (const m of ["request", "get", "post", "delete"] as const) h.axios[m].mockImplementation(numbers.axios[m] as never);
    db.onRaw(() => [{ locked: true }]);
  });

  const worker = () => h.job!({ name: "provision", data: { orgId: ORG } });

  it.each(BLOCKED)("%s: refused from the queue, not to be retried, and directly", async (status) => {
    setStatus(status);
    db.writes.length = 0;
    await expect(worker()).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(provisionDedicated(ORG)).rejects.toThrow("is blocked");
    expect(h.vendor).toEqual([]);
    // Only the onboarding page is told.
    expect(db.writes).toEqual(["tenantProvisioning.updateMany"]);
  });

  it.each(ALLOWED)("control %s: a number is bought", async (status) => {
    setStatus(status);
    await worker();
    expect(h.vendor).toEqual(BUYING);
    expect(db.writes).toContain("orgVapiNumber.upsert");
  });

  it.each(BLOCKED)("%s, then paid: the next request buys it", async (status) => {
    setStatus(status);
    await expect(worker()).rejects.toThrow();
    setStatus("ACTIVE");
    await worker();
    expect(h.vendor).toEqual(BUYING);
  });

  it("while buying is off: the job is skipped, the pool answers 409, and no rotation is planned", async () => {
    buying.NUMBER_PURCHASES_ENABLED = false;
    process.env.NUMBER_PROVISIONING_MODE = "pool";
    vi.mocked(numbersQueue.add).mockClear();
    try {
      await expect(worker()).resolves.toEqual({ skipped: "number_purchases_off" });
      expect((await app.post("/internal/numbers/pool", {})).status).toBe(409);
      expect((await app.post("/internal/numbers/pool/p1/rotate", {})).status).toBe(409);
      await scheduleWeeklyPoolRotation();
      expect(numbersQueue.add).not.toHaveBeenCalled();
      expect(h.vendor).toEqual([]);
    } finally {
      buying.NUMBER_PURCHASES_ENABLED = true;
    }
    await scheduleWeeklyPoolRotation();
    expect(numbersQueue.add).toHaveBeenCalledTimes(1);
  });

  it("the last failed try, or buying that is off, ends the wait on the onboarding page", async () => {
    const setup = () => db.row("tenantProvisioning", "tp")!.status;
    const reason = () => db.row("tenantProvisioning", "tp")!.failureReason;
    const run = (attemptsMade: number) => h.job!({ name: "provision", data: { orgId: ORG }, attemptsMade, opts: { attempts: 5 } });
    db.seed("tenantProvisioning", { id: "tp", organizationId: ORG, status: "PENDING", steps: {} });
    numbers.fail("vapi import");
    await expect(run(3)).rejects.toThrow();
    expect(setup()).toBe("PROVISIONING");
    numbers.fail("vapi import");
    await expect(run(4)).rejects.toThrow();
    expect(setup()).toBe("FAILED");
    expect(reason()).toBe("Your phone number could not be set up. Please try again.");
    await prisma.tenantProvisioning.updateMany({ where: {}, data: { status: "PROVISIONING" } });
    buying.NUMBER_PURCHASES_ENABLED = false;
    try {
      await run(0);
    } finally {
      buying.NUMBER_PURCHASES_ENABLED = true;
    }
    expect(setup()).toBe("PENDING");
  });

  it("the daily job queues a release for a deleted customer's number", async () => {
    vi.mocked(numbersQueue.add).mockClear();
    db.seed("organization", { id: "gone", status: "ACTIVE", gdprDeletedAt: new Date() });
    db.seed("orgVapiNumber", { id: "n9", organizationId: "gone", status: "ACTIVE", vapiPhoneNumberId: "x" });
    await expect(h.job!({ name: "find-left", data: {} })).resolves.toEqual({ released: 1, unknown: 0 });
    expect(vi.mocked(numbersQueue.add).mock.calls.map((c) => c.slice(0, 2))).toEqual([["release", { orgId: "gone" }]]);
  });

  it("a failed status lookup buys nothing and stays retryable", async () => {
    db.failOnce("organization", "findMany");
    const error = await worker().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(UnrecoverableError);
    expect(h.vendor).toEqual([]);
  });

  it.each(BLOCKED)("%s: a number in use stays until its date, and then only goes if the subscription has ended", async (status) => {
    setStatus(status);
    await prisma.subscription.updateMany({ where: { organizationId: ORG }, data: { status: "CANCELED" } });
    db.seed("orgVapiNumber", { id: "n1", organizationId: ORG, status: "ACTIVE", vapiPhoneNumberId: "own", releaseAfter: null });
    await expect(releaseForOrg(ORG)).resolves.toEqual({ released: false });
    expect(h.vendor).toEqual([]);
    await prisma.orgVapiNumber.update({ where: { id: "n1" }, data: { releaseAfter: new Date(0) } });
    const goes = status !== "PAST_DUE";
    await expect(releaseForOrg(ORG)).resolves.toEqual({ released: goes });
    expect(h.vendor).toEqual(goes ? ["vapi release"] : []);
  });

  it("a shared pool number, held by a SUSPENDED placeholder, still rotates", async () => {
    db.seed("organization", { id: "pool::1", status: "SUSPENDED", gdprDeletedAt: null });
    db.seed("orgVapiNumber", { id: "p1", organizationId: "pool::1", status: "POOL", vapiPhoneNumberId: "old", areaCode: "415", provisionedAt: new Date(0), lastRotatedAt: null });
    await rotatePoolNumber("p1");
    expect(h.vendor).toEqual([...BUYING, "vapi release"]);
  });
});

describe("live-call tools", () => {
  beforeEach(() => {
    db.seed("availabilityRule", { id: "rule-2", organizationId: ORG, active: true, weekday: 2, startTime: "09:00", endTime: "17:00", slotMinutes: 30, minLeadMinutes: 0, timezone: "UTC" });
    db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS" });
  });
  it.each(BLOCKED)("%s: a meeting can still be booked", async (status) => {
    setStatus(status);
    await expect(handleBookMeeting("call-1", { startIso: "2027-01-05T10:00:00.000Z" })).resolves.toMatchObject({ ok: true });
    expect(db.rows("calendarBooking")).toHaveLength(1);
  });
});

describe.each(BLOCKED)("a call in progress when the organisation is %s", (status) => {
  beforeEach(() => {
    db.seed("callLog", { id: "cl-1", vapiCallId: "call-1", leadId: "lead-1", status: "IN_PROGRESS", duration: 0, summary: null, createdAt: new Date() });
    setStatus(status);
  });
  async function settle() {
    await Promise.all(h.pending);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }

  it("its end stores the transcript, duration and cost and queues the follow-up", async () => {
    const res = await app.webhook({
      type: "end-of-call-report",
      call: { id: "call-1" },
      transcript: "WORDS-end",
      durationSeconds: 61,
      cost: 0.12,
    });
    await settle();
    expect(res.status).toBe(200);
    expect(db.row("callLog", "cl-1")).toMatchObject({ transcript: "WORDS-end", duration: 61, cost: 0.12, vapiCostCents: 15 });
    expect(h.queueAdd).toHaveBeenCalledWith("callCompleted", expect.anything(), expect.anything());
  });

  it("a spoken opt-out is recorded and ends the call", async () => {
    await app.webhook({ type: "transcript", role: "user", transcript: "Please stop calling me", call: { id: "call-1", monitor: { controlUrl: "https://ws.aws-us-west-2.vapi.ai/call-1/control" } } });
    await settle();
    expect(h.vendor).toEqual([END_CALL]);
    expect(db.rows("dncEntry").map((r) => r.phoneE164)).toEqual([PHONE]);
    expect(db.row("lead", "lead-1")).toMatchObject({ doNotCall: true, status: "DO_NOT_CALL" });
  });
});

describe("prompt shadow run", () => {
  beforeEach(() => {
    db.seed("promptShadowRun", { id: "run-1", organizationId: ORG, variantId: "v1", daysBack: 30, filterIndustry: null, sampleSize: 5 });
    db.seed("promptVariant", { id: "v1", organizationId: ORG, body: "new prompt" });
    for (const n of [1, 2, 3]) {
      db.seed("callLog", { id: `cl-${n}`, leadId: "lead-1", transcript: `WORDS-${n}`, createdAt: new Date() });
    }
  });
  const run = () => db.row("promptShadowRun", "run-1");

  it.each(BLOCKED)("%s: nothing reaches Gemini and the run is FAILED", async (status) => {
    setStatus(status);
    await expect(runShadow("run-1", anyBudget)).resolves.toEqual({ status: "FAILED", total: 0 });
    expect(h.vendor).toEqual([]);
    expect(run()).toMatchObject({ status: "FAILED", errorMessage: "organization_blocked" });
  });

  it.each(BLOCKED)("%s during the run: nothing more is sent and it isn't COMPLETED", async (status) => {
    db.after("promptShadowResult", "create", () => setStatus(status));
    await runShadow("run-1", anyBudget);
    expect(h.vendor).toEqual(["gemini"]);
    expect(run()).toMatchObject({ status: "FAILED", errorMessage: "organization_blocked" });
  });

  it.each(ALLOWED)("control %s: every transcript is evaluated", async (status) => {
    setStatus(status);
    await expect(runShadow("run-1", anyBudget)).resolves.toEqual({ status: "COMPLETED", total: 3 });
    expect(h.vendor).toEqual(["gemini", "gemini", "gemini"]);
  });

  it("deleted during the run: ends as before CAL-124", async () => {
    db.after("promptShadowResult", "create", () => {
      void db.organization.update({ where: { id: ORG }, data: { gdprDeletedAt: new Date() } });
    });
    await expect(runShadow("run-1", anyBudget)).resolves.toEqual({ status: "COMPLETED", total: 1 });
    expect(h.vendor).toEqual(["gemini"]);
  });
});

describe("number reputation scan", () => {
  beforeEach(() => {
    db.seed("organization", { id: "org-b", status: "ACTIVE", gdprDeletedAt: null });
    db.seed("localPresenceNumber", { id: "lp-b", organizationId: "org-b", areaCode: "212", status: "ACTIVE", e164: "+12125550111" });
  });
  const lookups = (e164: string) => h.vendor.filter((v) => v.includes(encodeURIComponent(e164)));

  it.each(BLOCKED)("%s: no lookup for its number; another organisation's is checked", async (status) => {
    setStatus(status);
    await runReputationCheck();
    expect(lookups("+14155550199")).toEqual([]);
    expect(lookups("+12125550111")).toHaveLength(2);
    expect(db.row("localPresenceNumber", "lp-1")).not.toHaveProperty("lastReputationAt");
  });

  it.each(ALLOWED)("control %s: its number is looked up", async (status) => {
    setStatus(status);
    await runReputationCheck();
    expect(lookups("+14155550199")).toHaveLength(2);
  });
});
