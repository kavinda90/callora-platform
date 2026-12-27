/**
 * CAL-070 — nothing is sent, classified or stored for an organisation that is
 * being deleted: /internal/send-email, queued cold, outreach, marketing and
 * automation sends, and cold replies.
 *
 * Real routes and workers, real `meterAndCharge` and `isOrgClosed` on a fake
 * database. SMTP, Resend, Gemini and the queues are fakes. Every "nothing
 * happens" case has a control where the same input does send or write.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";
import sendRouter from "../routes/send.js";
import inboundRouter from "../routes/coldEmailInbound.js";
import complianceRouter from "../routes/emailCompliance.js";
import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";
import { emailCampaignDispatch } from "../workers/emailCampaignWorker.js";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import { coldReplyClassify } from "../workers/coldReplyWorker.js";
import { replyAddressFor } from "../lib/replyToken.js";
import { svixHeaders, toSecret, INBOUND_KEY } from "./helpers/svix.js";

const h = vi.hoisted(() => {
  process.env.COLD_EMAIL_SENDING_ENABLED = "true";
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.SMTP_HOST = "smtp.test";
  process.env.RESEND_API_KEY = "re_test_dummy";
  process.env.COLD_EMAIL_TRACK_SECRET = "cal070-track-secret-0123456789abcdef";
  process.env.COLD_EMAIL_REPLY_DOMAIN = "reply.callora-test.example";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    batch: vi.fn(async (payload: unknown[]) => payload.map((_, i) => `b-${i}`)),
    resend: vi.fn(async (_mail: unknown) => ({ id: "re-1" })),
    gemini: vi.fn(async (_prompt: unknown) => ({
      response: {
        text: () => '{"classification":"INTERESTED","summary":"wants pricing"}',
        usageMetadata: { totalTokenCount: 10 },
      },
    })),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("./helpers/jsonPath")).withJsonPath(
      (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
    ),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
    logger: h.log,
  };
});
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp, verify: async () => true }) } }));
vi.mock("../lib/resendClient.js", () => ({
  sendResendEmail: h.resend,
  sendResendBatch: h.batch,
  getReceivedEmail: async () => ({ text: "Please send pricing", html: "" }),
  ResendError: class extends Error {},
}));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("../config.js", () => ({
  getServiceSecret: async (name: string) =>
    name.startsWith("SMTP_") ? process.env[name] ?? "" : name === "RESEND_INBOUND_SECRET" ? `whsec_${Buffer.from("inbound-route-signing-key-987654321").toString("base64")}` : "dummy",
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
}
const db = prisma as unknown as FakeDb;
const MARKED = new Date("2026-12-25T00:00:00Z");
const PROSPECT = "prospect@target.test";
const SEND_ID = "cmsendaaaaaaaaaaaaaaaaaaa";

const realFetch = globalThis.fetch;
const billingCalls: string[] = [];
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  if (!String(input).startsWith("http://billing.test")) return realFetch(input, init);
  billingCalls.push(String(input));
  return new Response("{}", { status: 200 });
});

let server: Server;
let base = "";
const consoleSpies: ReturnType<typeof vi.spyOn>[] = [];

beforeAll(async () => {
  const app = express();
  app.use("/api/cold-email/inbound", inboundRouter);
  app.use(express.json());
  app.use("/internal", sendRouter);
  app.use("/api/email", complianceRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    consoleSpies.push(vi.spyOn(console, m).mockImplementation(() => undefined));
  }
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const logged = () =>
  [...consoleSpies, ...Object.values(h.log)].flatMap((s) => (s as any).mock.calls).flat();
const loggedText = () => logged().map((v) => inspect(v, { depth: 8 })).join("\n");

/** One organisation with everything each send path needs. */
function seedOrg(id: string, marked: boolean) {
  db.seed("plan", { id: `plan-${id}`, maxEmailsPerMonth: null, maxGeminiTokensPerMonth: null });
  db.seed("organization", { id, gdprDeletedAt: marked ? MARKED : null });
  db.seed("subscription", { id: `sub-${id}`, organizationId: id, planId: `plan-${id}` });
}

beforeEach(() => {
  db.reset();
  billingCalls.length = 0;
  for (const f of [h.smtp, h.batch, h.resend, h.gemini, h.queueAdd]) f.mockClear();
  Object.values(h.log).forEach((f) => f.mockClear());
  consoleSpies.forEach((s) => s.mockClear());
});

const nothingSent = () => {
  expect(h.smtp).not.toHaveBeenCalled();
  expect(h.resend).not.toHaveBeenCalled();
  expect(h.batch).not.toHaveBeenCalled();
};

// ---------------------------------------------------------------------------
// POST /internal/send-email
// ---------------------------------------------------------------------------
async function sendEmailRequest(body: Row) {
  const res = await realFetch(`${base}/internal/send-email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ template: "welcome", to: PROSPECT, data: {}, ...body }),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

describe("POST /internal/send-email", () => {
  beforeEach(() => db.seed("user", { id: "u", email: PROSPECT, optionalEmailsOffAt: null }));

  it.each([
    [undefined, 200, { ok: true, skipped: true, reason: "ORG_CLOSED" }],
    [false, 200, { ok: true, skipped: true, reason: "ORG_CLOSED" }],
    [true, 409, { error: "ORG_CLOSED" }],
  ])("marked, required=%s: %s, nothing sent, metered, stored or logged", async (required, status, body) => {
    seedOrg("a", true);

    expect(await sendEmailRequest({ organizationId: "a", required })).toEqual({ status, body });

    nothingSent();
    expect(db.writes).toEqual([]);
    expect(loggedText()).not.toContain(PROSPECT);
  });

  it.each([undefined, true])("control, unmarked, required=%s: sent and metered", async (required) => {
    seedOrg("a", false);

    expect(await sendEmailRequest({ organizationId: "a", required })).toEqual({ status: 200, body: { ok: true } });

    expect(h.smtp).toHaveBeenCalledTimes(1);
    expect(db.rows("usageRecord")[0].emailsSent).toBe(1);
  });

  it("an unknown organisation gets nothing", async () => {
    expect((await sendEmailRequest({ organizationId: "ghost" })).body.reason).toBe("ORG_CLOSED");
    nothingSent();
  });

  it.each([undefined, true])("a failed organisation lookup, required=%s: 500 and nothing sent or stored", async (required) => {
    seedOrg("a", false);
    db.failOnce("organization", "findUnique");

    expect((await sendEmailRequest({ organizationId: "a", required })).status).toBe(500);

    nothingSent();
    expect(db.writes).toEqual([]);
    expect(loggedText()).not.toContain(PROSPECT);
  });

  it("a failed organisation lookup logs no error object", async () => {
    seedOrg("a", false);
    db.failOnce("organization", "findUnique");
    await sendEmailRequest({ organizationId: "a" });
    expect(logged().some((v) => v instanceof Error)).toBe(false);
  });

  it("is skipped even when the meter's own subscription lookup would fail", async () => {
    seedOrg("a", true);
    db.failOnce("subscription", "findUnique");
    expect((await sendEmailRequest({ organizationId: "a" })).body.reason).toBe("ORG_CLOSED");
    nothingSent();
  });

  it.each(["passwordReset", "welcome", "verifyEmail"])(
    "a platform email (%s, no organisation) is still sent during a deletion",
    async (template) => {
      seedOrg("a", true);
      db.seed("user", { id: "admin", email: "admin@customer.test", optionalEmailsOffAt: null });

      const res = await sendEmailRequest({ template, to: "admin@customer.test", data: { resetUrl: "https://x.test/r" } });

      expect(res).toEqual({ status: 200, body: { ok: true } });
      expect(h.smtp).toHaveBeenCalledWith(expect.objectContaining({ to: "admin@customer.test" }));
    },
  );
});

// ---------------------------------------------------------------------------
// Queued cold send (job queued before the mark)
// ---------------------------------------------------------------------------
const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };

function seedSenderPool() {
  db.seed("coldEmailDomain", { id: "dom", status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true, organizationId: null, cooldownUntil: null, sentToday: 0, dailyCapCurrent: 100, rotationWeight: 1 });
  db.seed("coldEmailSender", { id: "snd", domainId: "dom", status: "ACTIVE", fromEmail: "hi@pool.test", replyToEmail: null, sentToday: 0, dailyCap: 100 });
}

function seedColdSend() {
  seedSenderPool();
  db.seed("coldSequence", { id: "seq", organizationId: "a", status: "RUNNING", deletedAt: null, personaFromName: "Ann", ...WINDOW });
  db.seed("coldRecipient", { id: "rcpt", sequenceId: "seq", organizationId: "a", email: PROSPECT, status: "ACTIVE", currentStep: 0, vars: { businessName: "Target" } });
  db.seed("coldSequenceStep", { id: "step", sequenceId: "seq", order: 0, waitDays: 0, subjectTemplate: "Quick question", bodyTemplate: "<p>Hello there, a short note about your business.</p>", textBodyTemplate: null, useAiOpener: true });
}

const runColdSend = () =>
  coldSendDispatch({ data: { recipientId: "rcpt", sequenceId: "seq", organizationId: "a", stepId: "step" } } as never);

describe("queued cold send", () => {
  it("marked: nothing sent and Gemini not called", async () => {
    seedOrg("a", true);
    seedColdSend();

    await runColdSend();

    nothingSent();
    expect(h.gemini).not.toHaveBeenCalled();
    expect(db.rows("usageRecord")).toEqual([]);
  });

  it("control, unmarked: the same job sends, with a Gemini opener", async () => {
    seedOrg("a", false);
    seedColdSend();

    await runColdSend();

    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect(db.rows("coldSend").map((r) => r.status)).toEqual(["SENT"]);
  });

  it("a meter lookup failure sends nothing", async () => {
    seedOrg("a", false);
    seedColdSend();
    db.failOnce("subscription", "findUnique");

    await expect(runColdSend()).rejects.toThrow("database unavailable");
    nothingSent();
  });

  it("marked: the sequence is paused, so its recipients don't fill every tick", async () => {
    seedOrg("a", true);
    seedColdSend();
    await runColdSend();
    expect(db.row("coldSequence", "seq")!.status).toBe("PAUSED");
  });

  it("a refused cold send for a marked organisation stores no address", async () => {
    seedOrg("a", true);
    seedColdSend();
    await runColdSend();
    expect(db.rows("coldSend")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Outreach email step, sequence set RUNNING after a failed step 2
// ---------------------------------------------------------------------------
function seedOutreach() {
  seedSenderPool();
  db.seed("outreachSequence", { id: "os", organizationId: "a", status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("outreachStep", { id: "ost", sequenceId: "os", order: 0, waitDays: 0, kind: "EMAIL", subjectTemplate: "Quick question", bodyTemplate: "<p>Hello there, a short note about your business.</p>", textBodyTemplate: null, useAiOpener: true });
  db.seed("outreachRecipient", { id: "or", sequenceId: "os", organizationId: "a", email: PROSPECT, status: "ACTIVE", currentStep: 0, nextActionAt: new Date(Date.now() - 1000), vars: { businessName: "Target" } });
}

describe("outreach email step", () => {
  it("marked: nothing sent, no Gemini and no send row", async () => {
    seedOrg("a", true);
    seedOutreach();

    await outreachTick({} as never);

    nothingSent();
    expect(h.gemini).not.toHaveBeenCalled();
    expect(db.rows("coldSend")).toEqual([]);
    expect(db.rows("coldRecipient")).toEqual([]);
  });

  it("control, unmarked: the same tick sends", async () => {
    seedOrg("a", false);
    seedOutreach();

    await outreachTick({} as never);

    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });

  it("a meter lookup failure sends nothing", async () => {
    seedOrg("a", false);
    seedOutreach();
    db.failOnce("subscription", "findUnique");

    await outreachTick({} as never);
    nothingSent();
  });
});

// ---------------------------------------------------------------------------
// Queued marketing batch
// ---------------------------------------------------------------------------
function seedCampaign() {
  db.seed("coldEmailDomain", { id: "dom-a", organizationId: "a", domain: "a.test", status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true });
  db.seed("emailCampaign", { id: "ec", organizationId: "a", status: "SENDING", fromName: "Ann", fromEmail: "ann@a.test", subject: "News", htmlBody: "<p>News</p>", totalSent: 0, totalRecipients: 10 });
}
const runDispatch = () => emailCampaignDispatch({ data: { campaignId: "ec", organizationId: "a", run: Date.now() } } as never);

describe("queued marketing campaign", () => {
  beforeEach(() => {
    db.seed("emailRecipientList", { id: "list", organizationId: "a" });
    db.seed("emailCampaignList", { id: "link", campaignId: "ec", listId: "list" });
    db.seed("emailRecipientListMember", { id: "mem", listId: "list", email: PROSPECT, unsubscribedAt: null });
  });

  it.each([true, false])("marked %s: a paused campaign's job queues nothing", async (marked) => {
    seedOrg("a", marked);
    seedCampaign();
    await prisma.emailCampaign.update({ where: { id: "ec" }, data: { status: "PAUSED" } });
    h.queueAdd.mockClear();
    await runDispatch();
    expect(h.queueAdd).not.toHaveBeenCalled();
    nothingSent();
  });

  it("marked: nothing sent", async () => {
    seedOrg("a", true);
    seedCampaign();

    await runDispatch();

    nothingSent();
    expect(db.rows("usageRecord")).toEqual([]);
  });

  it("control, unmarked: the same job sends", async () => {
    seedOrg("a", false);
    seedCampaign();

    await runDispatch();

    expect(h.batch).toHaveBeenCalledTimes(1);
    expect(db.rows("emailSend").map((r) => r.status)).toEqual(["SENT"]);
  });

  it("a meter lookup failure sends nothing", async () => {
    seedOrg("a", false);
    seedCampaign();
    db.failOnce("subscription", "findUnique");

    await expect(runDispatch()).rejects.toThrow("database unavailable");
    nothingSent();
  });

  it("a marked organisation stores no address", async () => {
    seedOrg("a", true);
    seedCampaign();
    await runDispatch();
    expect(db.rows("emailSend")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Queued automation tick
// ---------------------------------------------------------------------------
function seedAutomation() {
  db.seed("emailAutomation", { id: "au", organizationId: "a", active: true, sequence: [{ kind: "SEND_EMAIL", templateId: "tpl" }] });
  db.seed("emailAutomationRun", { id: "run", automationId: "au", organizationId: "a", status: "RUNNING", currentStep: 0, context: { email: PROSPECT, _next: { at: 0, tries: 0 } } });
  db.seed("emailTemplate", { id: "tpl", organizationId: "a", deletedAt: null, subject: "Hello", htmlBody: "<p>Hello</p>" });
}
const runTick = () => emailAutomationTick({ data: { runId: "run" } } as never);

describe("queued automation tick", () => {
  it("marked: nothing sent", async () => {
    seedOrg("a", true);
    seedAutomation();

    await runTick();

    nothingSent();
    expect(db.rows("usageRecord")).toEqual([]);
    expect(loggedText()).not.toContain(PROSPECT);
  });

  it("control, unmarked: the same job sends", async () => {
    seedOrg("a", false);
    seedAutomation();

    await runTick();

    expect(h.smtp).toHaveBeenCalledWith(expect.objectContaining({ to: { name: "", address: PROSPECT } }));
  });

  it("sends nothing for a marked organisation when the meter's lookup fails", async () => {
    seedOrg("a", true);
    seedAutomation();
    db.failOnce("subscription", "findUnique");
    await runTick();
    nothingSent();
  });

  it("a refused automation email is not stored", async () => {
    seedOrg("a", true);
    seedAutomation();
    await runTick();
    expect(db.rows("emailLog")).toEqual([]);
  });

  it("a suppressed address is not stored for a marked organisation", async () => {
    seedOrg("a", true);
    seedAutomation();
    db.seed("emailSuppression", { id: "s", email: PROSPECT, organizationId: "a", reason: "UNSUBSCRIBED" });
    await runTick();
    expect(db.rows("emailLog")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Cold replies
// ---------------------------------------------------------------------------
function seedSentCold() {
  db.seed("coldSequence", { id: "seq", organizationId: "a", stopOnReply: true, totalReplied: 0 });
  db.seed("coldRecipient", { id: "rcpt", sequenceId: "seq", organizationId: "a", email: PROSPECT, status: "ACTIVE", contactId: null, leadId: null });
  db.seed("coldSend", { id: SEND_ID, sequenceId: "seq", recipientId: "rcpt", organizationId: "a", email: PROSPECT });
}

async function inbound(svixId: string) {
  const body = JSON.stringify({
    type: "email.received",
    data: { email_id: "mail-1", from: PROSPECT, to: [replyAddressFor(SEND_ID)], subject: "Re: hi" },
  });
  const res = await realFetch(`${base}/api/cold-email/inbound/resend`, {
    method: "POST",
    headers: { "content-type": "application/json", ...svixHeaders(body, { key: INBOUND_KEY, id: svixId }) },
    body,
  });
  return { status: res.status, body: (await res.json()) as Row };
}

const crmRows = () => ["coldReply", "contact", "task", "deal"].flatMap((m) => db.rows(m));

describe("inbound cold reply", () => {
  it("marked: recorded as unmatched, with no reply, contact, task or job", async () => {
    expect(toSecret(INBOUND_KEY)).toContain("whsec_");
    seedOrg("a", true);
    seedSentCold();

    expect(await inbound("msg_marked")).toEqual({ status: 200, body: { received: true, matched: false } });

    expect(crmRows()).toEqual([]);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(db.writes.filter((w) => !w.startsWith("resendWebhookEvent."))).toEqual([]);
    expect(loggedText()).not.toContain(PROSPECT);
  });

  it("control, unmarked: the same event stores the reply and queues it", async () => {
    seedOrg("a", false);
    seedSentCold();

    expect((await inbound("msg_open")).body.matched).toBe(true);

    expect(db.rows("coldReply")).toHaveLength(1);
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
  });

  it("a failed lookup answers 500 and stores nothing, so Resend delivers again", async () => {
    seedOrg("a", false);
    seedSentCold();
    db.failOnce("organization", "findUnique");

    expect((await inbound("msg_retry")).status).toBe(500);

    expect(crmRows()).toEqual([]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });
});

describe("classify job queued before the mark", () => {
  const seedReply = () => {
    seedSentCold();
    db.seed("coldReply", { id: "reply", organizationId: "a", sequenceId: "seq", recipientId: "rcpt", fromEmail: PROSPECT, bodyText: "Please send pricing", handled: false });
  };
  const run = () => coldReplyClassify({ data: { replyId: "reply" } } as never);

  it("marked: no Gemini, contact, task or deal; the reply is only marked handled", async () => {
    seedOrg("a", true);
    seedReply();

    await run();

    expect(h.gemini).not.toHaveBeenCalled();
    expect(["contact", "task", "deal"].flatMap((m) => db.rows(m))).toEqual([]);
    expect(db.row("coldReply", "reply")!.handled).toBe(true);
    expect(db.writes).toEqual(["coldReply.update"]);
  });

  it("control, unmarked: classified, with a contact, task and deal", async () => {
    seedOrg("a", false);
    seedReply();

    await run();

    expect(h.gemini).toHaveBeenCalledTimes(1);
    expect([db.rows("contact"), db.rows("task"), db.rows("deal")].map((r) => r.length)).toEqual([1, 1, 1]);
  });
});

describe("unsubscribe link of an organisation being deleted", () => {
  it("still records the opt-out", async () => {
    seedOrg("a", true);
    const token = jwt.sign({ recipient: PROSPECT, orgId: "a" }, process.env.NEXTAUTH_SECRET!);

    const res = await realFetch(`${base}/api/email/unsubscribe?t=${token}`, { method: "POST" });

    expect(res.status).toBe(204);
    expect(db.rows("emailSuppression")).toEqual([
      expect.objectContaining({ email: PROSPECT, organizationId: "a", reason: "UNSUBSCRIBED" }),
    ]);
  });
});
