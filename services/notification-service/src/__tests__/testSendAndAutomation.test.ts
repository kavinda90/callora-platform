/**
 * CAL-054 — a campaign test send goes only to the organisation's own users, after
 * every check; an automation email is not sent while a check can't be run, and
 * goes out once when it can.
 *
 * Real route and worker, real shared quota code on a fake database. SMTP, billing
 * and the queues are fakes.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DelayedError } from "bullmq";
import { prisma } from "@callora/shared";
import marketingRouter from "../routes/emailMarketing.js";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import "../workers/index.js";

const h = vi.hoisted(() => {
  process.env.SMTP_HOST = "smtp.test";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    noSmtp: false,
    /** Only the test about the rate limit switches it on. */
    limits: false,
    processors: new Map<string, (job: unknown, token?: string) => Promise<unknown>>(),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
  };
});
// The transporter is kept once made, so a missing SMTP_HOST is faked here.
vi.mock("../lib/email.js", async () => {
  const actual = await vi.importActual<typeof import("../lib/email.js")>("../lib/email.js");
  return {
    ...actual,
    sendEmail: async (args: Parameters<typeof actual.sendEmail>[0]) => (h.noSmtp ? false : actual.sendEmail(args)),
  };
});
vi.mock("../middleware/orgRateLimit.js", async (original) => {
  const real = await original<typeof import("../middleware/orgRateLimit.js")>();
  return {
    orgRateLimit: (opts: Parameters<typeof real.orgRateLimit>[0]) => {
      const limiter = real.orgRateLimit(opts);
      return (req: any, res: any, next: () => void) => (h.limits ? limiter(req, res, next) : next());
    },
  };
});
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp }) } }));
vi.mock("bullmq", async () => ({
  ...(await vi.importActual<object>("bullmq")),
  Worker: class {
    constructor(name: string, processor: (job: unknown, token?: string) => Promise<unknown>) {
      h.processors.set(name, processor);
    }
    on() {
      return this;
    }
  },
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "dummy" }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], email: "u@u.test", role: "ADMIN" };
    next();
  },
}));
// Marketing email is off (CAL-037); these tests are about the code behind the switches.
vi.mock("../lib/marketingSwitches.js", () => ({
  EMAIL_CAMPAIGNS_ENABLED: true,
  EMAIL_AUTOMATIONS_ENABLED: true,
}));
vi.mock("../lib/queue.js", () => {
  const queue = { add: h.queueAdd };
  return {
    redisConnection: {},
    coldReplyQueue: queue,
    coldSendQueue: queue,
    emailCampaignQueue: queue,
    emailAutomationQueue: queue,
    coldSequenceTickQueue: queue,
    coldWarmupQueue: queue,
    outreachTickQueue: queue,
  };
});

// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
interface FakeDb {
  writes: string[];
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const realFetch = globalThis.fetch;
const capChecks: Row[] = [];
let capAnswer: () => Response | Promise<Response>;
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (url === "http://billing.test/internal/spend-cap/check") {
    capChecks.push(JSON.parse(init.body));
    return capAnswer();
  }
  return realFetch(input, init);
});

let server: Server;
let base = "";
const printed: unknown[] = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/marketing", marketingRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void printed.push(...args));
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  db.reset();
  capChecks.length = 0;
  printed.length = 0;
  capAnswer = () => new Response("{}", { status: 200 });
  h.smtp.mockReset().mockResolvedValue({ messageId: "smtp-1" });
  h.queueAdd.mockClear();
  h.noSmtp = false;
  h.limits = false;
});

const OWNER = "Owner.Person@A-team.test";
const OTHERS = "boss@b-team.test";
const PROSPECT = "lead@prospect.test";

function seedOrg(org: string, { status = "ACTIVE", maxEmails = null as number | null, deleted = false } = {}) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: maxEmails });
  db.seed("organization", { id: org, status, gdprDeletedAt: deleted ? new Date() : null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
const suppress = (email: string, organizationId: string | null) =>
  db.seed("emailSuppression", { id: `s-${organizationId}`, email, organizationId, reason: "UNSUBSCRIBED" });
const used = () => db.rows("usageRecord").reduce((sum, r) => sum + r.emailsSent, 0);
const logs = () => db.rows("emailLog").map((r) => [r.organizationId, r.recipient, r.status]);
const mailed = () => h.smtp.mock.calls.map((c) => (c[0] as { to: string }).to);
const printedText = () => printed.map((v) => (v instanceof Error ? v.message : JSON.stringify(v))).join(" ");

// ---------------------------------------------------------------------------
// Test sends
// ---------------------------------------------------------------------------
function seedTestSend(options?: Parameters<typeof seedOrg>[1]) {
  seedOrg("a", options);
  seedOrg("b");
  db.seed("user", { id: "ua", organizationId: "a", email: OWNER, emailVerified: true }, { id: "ub", organizationId: "b", email: OTHERS, emailVerified: true });
  db.seed("emailCampaign", { id: "ec-a", organizationId: "a", subject: "News", htmlBody: "<p>News</p>" });
}

async function testSend(testRecipient: unknown = OWNER.toLowerCase(), campaign = "ec-a") {
  const res = await realFetch(`${base}/marketing/campaigns/${campaign}/test-send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-org": "a" },
    body: JSON.stringify({ testRecipient }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

const refusal = (status: number, error: string) => ({ status, body: { error, message: expect.any(String) } });
function nothingSent() {
  expect(mailed()).toEqual([]);
  expect(used()).toBe(0);
}

describe("test send", () => {
  it.each([OWNER, OWNER.toLowerCase(), OWNER.toUpperCase()])(
    "to the team member typed as %s: sent to the stored address, one unit, one SENT row",
    async (typed) => {
      seedTestSend();

      expect(await testSend(typed)).toEqual({ status: 200, body: { ok: true } });

      expect(mailed()).toEqual([OWNER]);
      expect((h.smtp.mock.calls[0][0] as { subject: string }).subject).toBe("[TEST] News");
      expect(used()).toBe(1);
      expect(logs()).toEqual([["a", OWNER, "SENT"]]);
      expect(capChecks).toEqual([{ orgId: "a", costCents: 1 }]);
      expect(db.rows("auditLog").map((r) => r.action)).toEqual(["EMAIL_CAMPAIGN_TEST_SEND"]);
      expect(printedText().toLowerCase()).not.toContain(OWNER.toLowerCase());
    },
  );

  it.each([PROSPECT, OTHERS, "ownerxperson@a-team.test", "owner_person@a-team.test"])(
    "%s is not on the team: refused, nothing sent, counted or reserved",
    async (typed) => {
      seedTestSend();

      expect(await testSend(typed)).toEqual(refusal(400, "recipient_not_in_organization"));

      nothingSent();
      expect(capChecks).toEqual([]);
      expect(logs()).toEqual([]);
    },
  );

  it("a team member who never confirmed the address: refused", async () => {
    seedTestSend();
    db.seed("user", { id: "uc", organizationId: "a", email: PROSPECT, emailVerified: false });
    expect(await testSend(PROSPECT)).toEqual(refusal(400, "recipient_not_in_organization"));
    nothingSent();
  });

  it("ten a minute for one organisation", async () => {
    h.limits = true;
    seedTestSend();
    for (let i = 0; i < 10; i++) expect((await testSend()).status).toBe(200);
    expect(await testSend()).toMatchObject({ status: 429, body: { message: expect.stringMatching(/in a minute/) } });
    expect(mailed()).toHaveLength(10);
  });

  it.each([undefined, 7, "not-an-address"])("%j is not an address", async (typed) => {
    seedTestSend();
    expect(await testSend(typed === undefined ? null : typed)).toEqual(refusal(400, "invalid_address"));
    nothingSent();
  });

  it("another organisation's campaign is not found", async () => {
    seedTestSend();
    db.seed("emailCampaign", { id: "ec-b", organizationId: "b", subject: "B", htmlBody: "<p>B</p>" });

    expect(await testSend(OWNER, "ec-b")).toEqual(refusal(404, "not_found"));

    nothingSent();
  });

  it.each(["a", null])("suppressed for %s: refused and logged as SUPPRESSED", async (org) => {
    seedTestSend();
    suppress(OWNER.toLowerCase(), org);

    expect(await testSend(OWNER.toUpperCase())).toEqual(refusal(409, "recipient_suppressed"));

    nothingSent();
    expect(capChecks).toEqual([]);
    expect(logs()).toEqual([["a", OWNER, "SUPPRESSED"]]);
  });

  it("another organisation's suppression doesn't block it", async () => {
    seedTestSend();
    suppress(OWNER.toLowerCase(), "b");

    expect((await testSend()).status).toBe(200);
  });

  it("stores nothing for a suppressed address of a deleted organisation", async () => {
    seedTestSend({ deleted: true });
    suppress(OWNER.toLowerCase(), "a");

    expect(await testSend()).toEqual(refusal(409, "recipient_suppressed"));

    expect(db.writes).toEqual([]);
  });

  it.each([{ status: "PAST_DUE" }, { status: "SUSPENDED" }, { status: "CANCELED" }, { deleted: true }])(
    "%j: refused, nothing sent, counted, reserved or stored",
    async (options) => {
      seedTestSend(options);

      expect(await testSend()).toEqual(refusal(402, "account_blocked"));

      nothingSent();
      expect(capChecks).toEqual([]);
      expect(db.writes).toEqual([]);
    },
  );

  it("blocked between the check and the meter: the same answer", async () => {
    seedTestSend();
    db.after("organization", "findMany", () =>
      void prisma.organization.update({ where: { id: "a" }, data: { status: "SUSPENDED" } }),
    );

    expect(await testSend()).toEqual(refusal(402, "account_blocked"));

    nothingSent();
  });

  it("spend cap reached: refused before the meter", async () => {
    seedTestSend();
    capAnswer = () => new Response(JSON.stringify({ scope: "daily" }), { status: 402 });

    expect(await testSend()).toEqual(refusal(402, "spend_cap_reached"));

    nothingSent();
    expect(logs()).toEqual([]);
  });

  it("allowance used up: refused", async () => {
    seedTestSend({ maxEmails: 0 });

    expect(await testSend()).toEqual(refusal(429, "email_quota_exceeded"));

    nothingSent();
  });

  it("no subscription: refused", async () => {
    seedTestSend();
    await prisma.subscription.deleteMany({ where: { organizationId: "a" } });

    expect(await testSend()).toEqual(refusal(429, "email_quota_exceeded"));

    nothingSent();
  });

  it.each([
    ["emailCampaign", "findFirst"],
    ["user", "findMany"],
    ["emailSuppression", "findFirst"],
    ["organization", "findMany"],
    ["subscription", "findUnique"],
    ["usageRecord", "findUnique"],
  ])("a failed %s.%s: 500 without its text, and nothing sent", async (model, op) => {
    seedTestSend();
    db.failOnce(model, op);

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    nothingSent();
    expect(logs()).toEqual([]);
  });

  it.each([
    ["answers 500", () => new Response("{}", { status: 500 })],
    ["can't be reached", () => Promise.reject(new Error("connect refused"))],
  ])("billing %s: nothing sent or counted", async (_name, answer) => {
    seedTestSend();
    capAnswer = answer;

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    nothingSent();
  });

  it("SMTP fails: FAILED row, the unit stays used, no vendor text or address answered or printed", async () => {
    seedTestSend();
    h.smtp.mockRejectedValue(new Error(`550 mailbox ${OWNER} rejected`));

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    expect(logs()).toEqual([["a", OWNER, "FAILED"]]);
    expect(used()).toBe(1);
    expect(db.rows("auditLog")).toEqual([]);
    expect(printedText()).not.toContain(OWNER);
  });

  it("SMTP isn't configured: not reported or logged as sent", async () => {
    seedTestSend();
    h.noSmtp = true;

    expect(await testSend()).toEqual({ status: 500, body: { error: "internal_error" } });

    expect(logs()).toEqual([["a", OWNER, "FAILED"]]);
  });

  it.each(["emailLog", "auditLog"])("the %s write fails after the email left: still ok", async (model) => {
    seedTestSend();
    db.failOnce(model, "create");

    expect(await testSend()).toEqual({ status: 200, body: { ok: true } });

    expect(mailed()).toEqual([OWNER]);
    expect(logs().filter(([, , status]) => status === "PENDING")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Automation sends
// ---------------------------------------------------------------------------
function seedAutomation(options?: Parameters<typeof seedOrg>[1]) {
  seedOrg("a", options);
  db.seed("emailAutomation", { id: "au", organizationId: "a", sequence: [{ kind: "SEND_EMAIL", templateId: "tpl" }] });
  db.seed("emailAutomationRun", { id: "run", automationId: "au", organizationId: "a", contactId: "c", status: "RUNNING", currentStep: 0, context: { email: PROSPECT } });
  db.seed("emailTemplate", { id: "tpl", organizationId: "a", deletedAt: null, subject: "Hello", htmlBody: "<p>Hello</p>" });
  db.seed("contact", { id: "c", organizationId: "a", email: PROSPECT });
}

/** As BullMQ holds it: the data and the attempt count outlive one processing. */
function queuedJob(attemptsMade = 0) {
  const job = {
    name: "tick",
    data: { runId: "run" } as { runId: string; sentStep?: number },
    attemptsMade,
    opts: { attempts: 3 },
    moveToDelayed: vi.fn(async (_at: number, _token?: string) => undefined),
    updateData: vi.fn(async (data: { runId: string; sentStep?: number }) => void (job.data = data)),
  };
  return job;
}
const tick = (job: ReturnType<typeof queuedJob>) => emailAutomationTick(job as never, "lock");
const run = () => db.row("emailAutomationRun", "run")!;
const state = () => [run().status, run().currentStep];
const emailedOnce = () => {
  expect(mailed()).toEqual([PROSPECT]);
  expect(used()).toBe(1);
  expect(logs()).toEqual([["a", PROSPECT, "SENT"]]);
  expect(state()).toEqual(["COMPLETED", 1]);
};

describe("automation send", () => {
  it.each([
    ["organisation deletion", () => db.failOnce("organization", "findUnique")],
    ["suppression", () => db.failOnce("emailSuppression", "findFirst")],
    ["meter's subscription", () => db.failOnce("subscription", "findUnique")],
    ["meter's counter", () => db.failOnce("usageRecord", "findUnique")],
    ["meter and then the status", () => {
      db.failOnce("subscription", "findUnique");
      db.after("organization", "findMany", () => db.failOnce("organization", "findMany"));
    }],
    ["template", () => db.failOnce("emailTemplate", "findFirst")],
    ["contact", () => db.failOnce("contact", "findFirst")],
  ])("a failed %s lookup: the same job waits, and then sends once", async (_name, fail) => {
    seedAutomation();
    fail();
    const job = queuedJob();
    const before = Date.now();

    await expect(tick(job)).rejects.toBeInstanceOf(DelayedError);

    nothingSent();
    expect(logs()).toEqual([]);
    expect(state()).toEqual(["RUNNING", 0]);
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "lock");
    expect(job.moveToDelayed.mock.calls[0][0]).toBeGreaterThanOrEqual(before + 60_000);
    expect(h.queueAdd.mock.calls.filter((c) => c[1] && (c[1] as Row).runId)).toEqual([]);
    expect(printedText()).not.toContain(PROSPECT);

    await tick(job);
    await tick(job);

    emailedOnce();
  });

  it.each([
    ["emailAutomationRun", "findUnique"],
    ["organization", "findMany"],
  ])("a failed %s.%s is retried, and on the last attempt the job waits instead", async (model, op) => {
    seedAutomation();
    for (const attempt of [0, 1]) {
      db.failOnce(model, op);
      const job = queuedJob(attempt);
      await expect(tick(job)).rejects.toThrow("database unavailable");
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    }
    db.failOnce(model, op);
    const last = queuedJob(2);

    await expect(tick(last)).rejects.toBeInstanceOf(DelayedError);

    expect(last.moveToDelayed).toHaveBeenCalledTimes(1);
    nothingSent();
    expect(state()).toEqual(["RUNNING", 0]);
    await tick(last);
    emailedOnce();
  });

  it("the worker passes BullMQ's lock token on", async () => {
    seedAutomation();
    db.failOnce("emailSuppression", "findFirst");
    const job = queuedJob();

    await expect(h.processors.get("email-automation")!(job, "token-1")).rejects.toBeInstanceOf(DelayedError);

    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "token-1");
  });

  it("sent, but the run can't be written at all: the retry moves on without sending again", async () => {
    seedAutomation();
    db.failOnce("emailAutomationRun", "update");
    db.failOnce("emailAutomationRun", "update");
    const job = queuedJob();

    await expect(tick(job)).rejects.toThrow("database unavailable");
    expect(state()).toEqual(["RUNNING", 0]);
    await tick(job);

    emailedOnce();
  });

  it("what one job sent doesn't stop another step's email", async () => {
    seedAutomation();
    const job = queuedJob();
    job.data.sentStep = 1;

    await tick(job);

    emailedOnce();
  });

  it("suppressed: recorded and passed, as before", async () => {
    seedAutomation();
    suppress(PROSPECT, "a");

    await tick(queuedJob());

    nothingSent();
    expect(logs()).toEqual([["a", PROSPECT, "SUPPRESSED"]]);
    expect(state()).toEqual(["COMPLETED", 1]);
  });

  it("allowance used up: recorded and passed, as before", async () => {
    seedAutomation({ maxEmails: 0 });

    await tick(queuedJob());

    nothingSent();
    expect(logs()).toEqual([["a", PROSPECT, "QUOTA_EXCEEDED"]]);
    expect(state()).toEqual(["COMPLETED", 1]);
  });
});
