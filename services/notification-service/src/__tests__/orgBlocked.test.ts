/**
 * CAL-124 — an overdue, suspended or cancelled organisation sends nothing to a
 * prospect: the ticks pause what it has running, queued jobs send and record
 * nothing, and it starts again only when a user resumes it. Our own email,
 * opt-outs, bounces, complaints and replies keep working.
 *
 * Real routes and workers, real shared quota code on a fake database. SMTP,
 * Resend, Gemini, billing, calling and the queues are fakes.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express, { type Router } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { prisma } from "@callora/shared";
import sendRouter from "../routes/send.js";
import inboundRouter from "../routes/coldEmailInbound.js";
import resendRouter from "../routes/resendWebhook.js";
import complianceRouter from "../routes/emailCompliance.js";
import coldRouter from "../routes/coldEmailSequences.js";
import outreachRouter from "../routes/outreachSequences.js";
import marketingRouter from "../routes/emailMarketing.js";
import { coldSequenceTick } from "../workers/coldSequenceTickWorker.js";
import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";
import { emailCampaignDispatch } from "../workers/emailCampaignWorker.js";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import { pauseAutomationRuns, pauseBlockedOrgs, pauseColdSequence, pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { replyAddressFor } from "../lib/replyToken.js";
import { svixHeaders, EMAIL_KEY, INBOUND_KEY } from "./helpers/svix.js";

const h = vi.hoisted(() => {
  process.env.COLD_EMAIL_SENDING_ENABLED = "true";
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.SMTP_HOST = "smtp.test";
  process.env.RESEND_API_KEY = "re_test_dummy";
  process.env.COLD_EMAIL_TRACK_SECRET = "cal124-track-secret-0123456789abcdef";
  process.env.COLD_EMAIL_REPLY_DOMAIN = "reply.callora-test.example";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    batch: vi.fn(async (payload: Array<{ to: string }>) => payload.map((m) => `b-${m.to}`)),
    resend: vi.fn(async (_mail: { to: string }) => ({ id: "re-1" })),
    gemini: vi.fn(async (_prompt: unknown) => ({
      response: { text: () => "Nice shop.", usageMetadata: { totalTokenCount: 10 } },
    })),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  // The fake has no list relation. Every list seeded here is its organisation's
  // own, so dropping that filter changes no result.
  const listOwned = ["emailCampaignList", "emailRecipientListMember"];
  const prisma = new Proxy(fake, {
    get: (target, model: string) =>
      listOwned.includes(model)
        ? {
            findMany: ({ where: { list: _list, ...where }, ...args }: any) =>
              target[model].findMany({ ...args, where }),
          }
        : target[model],
  });
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("./helpers/jsonPath")).withJsonPath(prisma),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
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
  getServiceSecret: async (name: string) => {
    if (name.startsWith("SMTP_")) return process.env[name] ?? "";
    const key = (s: string) => `whsec_${Buffer.from(s).toString("base64")}`;
    if (name === "RESEND_INBOUND_SECRET") return key("inbound-route-signing-key-987654321");
    if (name === "RESEND_WEBHOOK_SECRET") return key("email-route-signing-key-0123456789");
    return "dummy";
  },
}));
vi.mock("../lib/webhookEmit.js", () => ({ emitTenantEvent: async () => undefined }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], email: "u@u.test", role: "ADMIN" };
    next();
  },
}));
// Campaigns are off (CAL-126); these tests are about the handlers behind that.
vi.mock("../middleware/campaignsUnavailable.js", () => ({
  campaignsUnavailable: (_req: unknown, _res: unknown, next: () => void) => next(),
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

const BLOCKED = ["PAST_DUE", "SUSPENDED", "CANCELED"];
const OPEN = ["ACTIVE", "TRIAL", "PAUSED_NO_CREDIT"];

const realFetch = globalThis.fetch;
const billing: string[] = [];
const dials: Row[] = [];
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (url.startsWith("http://billing.test")) {
    billing.push(`${url.slice("http://billing.test".length)} ${JSON.parse(init.body).orgId}`);
    return new Response("{}", { status: 200 });
  }
  if (url.startsWith("http://calling.test")) {
    dials.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ callLogId: "call-1" }), { status: 200 });
  }
  return realFetch(input, init);
});

let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use("/api/email", resendRouter);
  app.use("/api/cold-email/inbound", inboundRouter);
  app.use(express.json());
  app.use("/internal", sendRouter);
  app.use("/api/email", complianceRouter);
  const tenant: Array<[string, Router]> = [
    ["/cold", coldRouter],
    ["/outreach", outreachRouter],
    ["/marketing", marketingRouter],
  ];
  tenant.forEach(([path, router]) => app.use(path, router));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation(() => undefined);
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
  billing.length = 0;
  dials.length = 0;
  for (const f of [h.smtp, h.batch, h.resend, h.gemini, h.queueAdd]) f.mockClear();
});

// ---------------------------------------------------------------------------
// Seeds: every id ends in the organisation's, so two can live side by side.
// ---------------------------------------------------------------------------
const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };
const BODY = "<p>Hello there, a short note about your business.</p>";
const DUE = () => new Date(Date.now() - 1000);
const LATER = () => new Date(Date.now() + 24 * 60 * 60 * 1000);
const prospect = (kind: string, org: string) => `${kind}@${org}.prospect.test`;

function seedOrg(org: string, status: string) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: null, maxGeminiTokensPerMonth: null });
  db.seed("organization", { id: org, status, gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
const setStatus = (org: string, status: string) =>
  void prisma.organization.update({ where: { id: org }, data: { status: status as never } });
/** The status changes after the worker's own check has read it, before the meter does. */
const blockAfterCheck = (org: string, status: string) =>
  db.after("organization", "findMany", () => setStatus(org, status));

function seedPool() {
  db.seed("coldEmailDomain", { id: "pool", status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true, organizationId: null, cooldownUntil: null, sentToday: 0, dailyCapCurrent: 100, rotationWeight: 1 });
  db.seed("coldEmailSender", { id: "snd", domainId: "pool", status: "ACTIVE", fromEmail: "hi@pool.test", replyToEmail: null, sentToday: 0, dailyCap: 100 });
}

function seedCold(org: string, nextSendAt = DUE()) {
  db.seed("coldSequence", { id: `cold-${org}`, organizationId: org, name: "Cold", status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("coldSequenceStep", { id: `cstep-${org}`, sequenceId: `cold-${org}`, order: 0, waitDays: 0, subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: true });
  db.seed("coldRecipient", { id: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, email: prospect("cold", org), status: "ACTIVE", currentStep: 0, nextSendAt, vars: {} });
}
const coldJob = (org: string) =>
  coldSendDispatch({ data: { recipientId: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, stepId: `cstep-${org}` } } as never);

function seedOutreach(org: string, kind: "EMAIL" | "CALL" = "EMAIL", nextActionAt = DUE()) {
  db.seed("outreachSequence", { id: `out-${org}`, organizationId: org, status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("outreachStep", { id: `ostep-${org}`, sequenceId: `out-${org}`, order: 0, waitDays: 0, kind, subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: false, callPrompt: "hi", callMaxDurationSec: 60 });
  db.seed("outreachRecipient", { id: `orcpt-${org}`, sequenceId: `out-${org}`, organizationId: org, email: prospect("outreach", org), phone: "+15550100100", status: "ACTIVE", currentStep: 0, nextActionAt, vars: {} });
}

function seedCampaign(org: string, status = "SENDING") {
  db.seed("coldEmailDomain", { id: `dom-${org}`, organizationId: org, domain: `${org}.sender.test`, status: "ACTIVE", spfVerified: true, dkimVerified: true, dmarcVerified: true });
  db.seed("emailCampaign", { id: `ec-${org}`, organizationId: org, status, fromName: "Ann", fromEmail: `ann@${org}.sender.test`, subject: "News", htmlBody: "<p>News</p>", totalSent: 0, totalRecipients: 2 });
  db.seed("emailRecipientList", { id: `list-${org}`, organizationId: org });
  db.seed("emailCampaignList", { id: `cl-${org}`, campaignId: `ec-${org}`, listId: `list-${org}` });
  for (const n of ["one", "two"]) {
    db.seed("emailRecipientListMember", { id: `${n}-${org}`, listId: `list-${org}`, email: prospect(n, org), unsubscribedAt: null });
  }
}
const dispatchJob = (org: string) =>
  emailCampaignDispatch({ data: { campaignId: `ec-${org}`, organizationId: org, run: Date.now() } } as never);

function seedAutomation(org: string, sequence: Row[] = [{ kind: "SEND_EMAIL", templateId: `tpl-${org}` }]) {
  db.seed("emailAutomation", { id: `au-${org}`, organizationId: org, sequence, active: true });
  db.seed("emailAutomationRun", { id: `run-${org}`, automationId: `au-${org}`, organizationId: org, status: "RUNNING", currentStep: 0, context: { email: prospect("auto", org), _next: { at: 0, tries: 0 } } });
  db.seed("emailTemplate", { id: `tpl-${org}`, organizationId: org, deletedAt: null, subject: "Hello", htmlBody: "<p>Hello</p>" });
}
const automationJob = (org: string) => emailAutomationTick({ data: { runId: `run-${org}` } } as never);

function seedAll(org: string) {
  seedCold(org);
  seedOutreach(org);
  seedCampaign(org);
  seedAutomation(org);
}

const tick = () => Promise.all([coldSequenceTick({} as never), outreachTick({} as never)]);
const queued = (name: string) => h.queueAdd.mock.calls.filter((c) => c[0] === name).map((c) => c[1] as Row);
const mailedTo = () => [
  ...h.resend.mock.calls.map((c) => c[0].to),
  ...h.batch.mock.calls.flatMap((c) => c[0].map((m) => m.to)),
  // Automations give nodemailer an object, our own emails a string.
  ...h.smtp.mock.calls.map((c) => {
    const { to } = c[0] as { to: string | { address: string } };
    return typeof to === "string" ? to : to.address;
  }),
];
const nothingSent = () => {
  expect(mailedTo()).toEqual([]);
  expect(h.gemini).not.toHaveBeenCalled();
  expect(dials).toEqual([]);
};
/** No row that says "sent", "skipped" or "failed", and no advanced step. */
function untouched(org: string) {
  for (const m of ["coldSend", "emailSend", "emailLog"]) expect(db.rows(m)).toEqual([]);
  expect(db.row("coldRecipient", `rcpt-${org}`) ?? { currentStep: 0, status: "ACTIVE" }).toMatchObject({ currentStep: 0, status: "ACTIVE" });
  expect(db.row("outreachRecipient", `orcpt-${org}`) ?? { currentStep: 0, status: "ACTIVE" }).toMatchObject({ currentStep: 0, status: "ACTIVE" });
  expect(db.row("emailAutomationRun", `run-${org}`)?.currentStep ?? 0).toBe(0);
}
const statuses = (org: string) => ({
  cold: db.row("coldSequence", `cold-${org}`)?.status,
  outreach: db.row("outreachSequence", `out-${org}`)?.status,
  campaign: db.row("emailCampaign", `ec-${org}`)?.status,
  run: db.row("emailAutomationRun", `run-${org}`)?.status,
});
const PAUSED = { cold: "PAUSED", outreach: "PAUSED", campaign: "PAUSED", run: "PAUSED" };
const audits = () =>
  db.rows("auditLog").map(({ id: _id, createdAt: _at, ...rest }) => rest);
const auditRow = (org: string, entity: string, entityId: string | null, count?: number) => ({
  actorType: "SYSTEM",
  actorId: "system",
  organizationId: org,
  targetOrganizationId: org,
  action: "WORK_PAUSED_ORG_BLOCKED",
  entity,
  entityId,
  metadata: count === undefined ? undefined : { count },
});

async function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Row) : null };
}

// ---------------------------------------------------------------------------
// The ticks
// ---------------------------------------------------------------------------
describe.each(BLOCKED)("tick, %s", (status) => {
  it("pauses both sequence kinds, the campaign and the runs, with one audit row each", async () => {
    seedOrg("a", status);
    seedPool();
    seedAll("a");

    await tick();
    await tick();

    expect(statuses("a")).toEqual(PAUSED);
    expect(audits()).toEqual(
      expect.arrayContaining([
        auditRow("a", "ColdSequence", "cold-a"),
        auditRow("a", "OutreachSequence", "out-a"),
        auditRow("a", "EmailCampaign", "ec-a"),
        auditRow("a", "EmailAutomationRun", null, 1),
      ]),
    );
    expect(audits()).toHaveLength(4);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(billing).toEqual([]);
    nothingSent();
    untouched("a");
  });

  it("pauses with nothing due yet, and a scheduled campaign", async () => {
    seedOrg("a", status);
    seedCold("a", LATER());
    seedOutreach("a", "EMAIL", LATER());
    seedCampaign("a", "SCHEDULED");

    await coldSequenceTick({} as never);

    expect(statuses("a")).toEqual({ ...PAUSED, run: undefined });
  });

  it("leaves finished, draft and hidden shadow work as it is", async () => {
    seedOrg("a", status);
    seedCampaign("a", "DRAFT");
    db.seed("coldSequence", { id: "osh_1", organizationId: "a", name: "__outreach_shadow__", status: "RUNNING", deletedAt: null });
    db.seed("emailAutomationRun", { id: "done", organizationId: "a", status: "COMPLETED" });

    await tick();

    expect(db.row("emailCampaign", "ec-a")!.status).toBe("DRAFT");
    expect(db.row("coldSequence", "osh_1")!.status).toBe("RUNNING");
    expect(db.row("emailAutomationRun", "done")!.status).toBe("COMPLETED");
    expect(audits()).toEqual([]);
  });

  it("dials nobody", async () => {
    seedOrg("a", status);
    seedOutreach("a", "CALL");

    await outreachTick({} as never);

    expect(dials).toEqual([]);
    untouched("a");
  });

  it("300 due recipients of a blocked organisation don't delay another's", async () => {
    seedOrg("b", status);
    seedOrg("a", "ACTIVE");
    seedPool();
    seedCold("b", new Date(0));
    seedOutreach("b", "EMAIL", new Date(0));
    for (let i = 0; i < 300; i++) {
      db.seed("coldRecipient", { id: `b${i}`, sequenceId: "cold-b", organizationId: "b", email: `${i}@b.test`, status: "ACTIVE", currentStep: 0, nextSendAt: new Date(0) });
      db.seed("outreachRecipient", { id: `ob${i}`, sequenceId: "out-b", organizationId: "b", email: `o${i}@b.test`, status: "ACTIVE", currentStep: 0, nextActionAt: new Date(0), vars: {} });
    }
    seedCold("a");
    seedOutreach("a");

    await tick();

    expect(queued("send").map((j) => j.organizationId)).toEqual(["a"]);
    expect(mailedTo()).toEqual([prospect("outreach", "a")]);
    expect(billing.filter((c) => c.endsWith(" b"))).toEqual([]);
  });
});

describe.each(OPEN)("tick, control %s", (status) => {
  it("pauses nothing, queues the cold step, emails and dials", async () => {
    seedOrg("a", status);
    seedOrg("c", status);
    seedPool();
    seedAll("a");
    seedOutreach("c", "CALL");

    await tick();

    expect(statuses("a")).toEqual({ cold: "RUNNING", outreach: "RUNNING", campaign: "SENDING", run: "RUNNING" });
    expect(queued("send").map((j) => j.recipientId)).toEqual(["rcpt-a"]);
    expect(mailedTo()).toEqual([prospect("outreach", "a")]);
    expect(dials.map((d) => d.organizationId)).toEqual(["c"]);
    expect(audits()).toEqual([]);
  });
});

it("a tick that can't read the status sends and queues nothing", async () => {
  seedOrg("a", "ACTIVE");
  seedPool();
  seedAll("a");

  db.failOnce("organization", "findMany");
  await expect(coldSequenceTick({} as never)).rejects.toThrow("database unavailable");
  db.failOnce("organization", "findMany");
  await expect(outreachTick({} as never)).rejects.toThrow("database unavailable");

  expect(h.queueAdd).not.toHaveBeenCalled();
  nothingSent();
  untouched("a");
});

// ---------------------------------------------------------------------------
// Jobs that were already queued
// ---------------------------------------------------------------------------
type Sender = [string, (org: string) => void, (org: string) => Promise<void>, keyof typeof PAUSED, string[]];
const SENDERS: Sender[] = [
  ["cold job", (o) => seedCold(o), coldJob, "cold", ["cold"]],
  ["marketing campaign", (o) => seedCampaign(o), (o) => dispatchJob(o), "campaign", ["one", "two"]],
  ["automation tick", (o) => seedAutomation(o), automationJob, "run", ["auto"]],
];

describe.each(SENDERS)("queued %s", (_name, seed, job, kind, to) => {
  beforeEach(() => {
    seedPool();
    seed("a");
  });

  it.each(BLOCKED)("%s: nothing sent or recorded, and its work is paused", async (status) => {
    seedOrg("a", status);

    await job("a");

    nothingSent();
    untouched("a");
    expect(statuses("a")[kind]).toBe("PAUSED");
    expect(audits()).toHaveLength(1);
    expect(billing).toEqual([]);
    expect(db.rows("usageRecord")).toEqual([]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it.each(BLOCKED)("%s between the check and the meter: the same", async (status) => {
    seedOrg("a", "ACTIVE");
    blockAfterCheck("a", status);

    await job("a");

    nothingSent();
    untouched("a");
    expect(statuses("a")[kind]).toBe("PAUSED");
    expect(audits()).toHaveLength(1);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it.each(OPEN)("control %s: sent", async (status) => {
    seedOrg("a", status);

    await job("a");

    expect(mailedTo()).toEqual(to.map((t) => prospect(t, "a")));
    expect(audits()).toEqual([]);
  });

  it("a status that can't be read: nothing sent, and it stays running for the retry", async () => {
    seedOrg("a", "ACTIVE");
    const before = statuses("a")[kind];
    db.failOnce("organization", "findMany");

    await expect(job("a")).rejects.toThrow("database unavailable");

    nothingSent();
    untouched("a");
    expect(statuses("a")[kind]).toBe(before);
  });
});

describe.each(BLOCKED)("%s, other queued work", (status) => {
  it.each(["SENDING", "SCHEDULED"])("a %s campaign's dispatch pauses it and ends", async (campaign) => {
    seedOrg("a", status);
    seedCampaign("a", campaign);

    await dispatchJob("a");

    expect(statuses("a").campaign).toBe("PAUSED");
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("a paused campaign's dispatch is not queued again", async () => {
    seedOrg("a", status);
    seedCampaign("a", "PAUSED");

    await dispatchJob("a");

    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(audits()).toEqual([]);
  });

  it.each(["SENT", "DRAFT"])("a late dispatch leaves a %s campaign as it is", async (campaign) => {
    seedOrg("a", status);
    seedCampaign("a", campaign);

    await dispatchJob("a");

    expect(statuses("a").campaign).toBe(campaign);
    nothingSent();
  });

  it("a waiting automation is paused at its step, with all the organisation's runs in one audit row", async () => {
    seedOrg("a", status);
    seedAutomation("a", [{ kind: "WAIT", days: 1 }]);
    db.seed("emailAutomationRun", { id: "second", automationId: "au-a", organizationId: "a", status: "RUNNING", currentStep: 0 });

    await automationJob("a");
    await automationJob("a");

    expect(db.rows("emailAutomationRun").map((r) => [r.status, r.currentStep])).toEqual([["PAUSED", 0], ["PAUSED", 0]]);
    expect(audits()).toEqual([auditRow("a", "EmailAutomationRun", null, 2)]);
    expect(h.queueAdd).not.toHaveBeenCalled();
  });

  it("an outreach email blocked between the tick's check and the meter is not sent or recorded", async () => {
    seedOrg("a", "ACTIVE");
    seedPool();
    seedOutreach("a");
    blockAfterCheck("a", status);

    await outreachTick({} as never);

    nothingSent();
    expect(db.rows("coldSend")).toEqual([]);
    expect(db.row("outreachRecipient", "orcpt-a")!.currentStep).toBe(0);
    await outreachTick({} as never);
    expect(statuses("a").outreach).toBe("PAUSED");
  });

  it("an automation whose meter can't read the subscription still sends nothing", async () => {
    seedOrg("a", "ACTIVE");
    seedAutomation("a");
    blockAfterCheck("a", status);
    db.failOnce("subscription", "findUnique");

    await automationJob("a");

    nothingSent();
    untouched("a");
    expect(statuses("a").run).toBe("PAUSED");
  });
});

// ---------------------------------------------------------------------------
// Our own email
// ---------------------------------------------------------------------------
const COACHING = {
  recipientName: "Bo", weekStart: "2026-12-21", headline: null, summary: null, insights: [],
  stats: { callsTotal: 1, callsConnected: 1, callsQualified: 0, callsBooked: 0, avgDurationSec: 30 },
  benchmarks: { orgRate: null, topQuartileRate: null },
};
describe.each([...BLOCKED, ...OPEN])("POST /internal/send-email, %s", (status) => {
  it.each([
    ["welcome", true],
    ["passwordReset", false],
    ["verifyEmail", undefined],
    ["trialExpiry", undefined],
    ["qualifiedLead", undefined],
    ["callBack", undefined],
    ["weeklyCoaching", undefined],
  ])("%s (required=%s) goes out and is metered", async (template, required) => {
    seedOrg("a", status);
    db.seed("user", { id: "owner", email: "owner@customer.test", optionalEmailsOffAt: null });

    const res = await request("POST", "/internal/send-email", { template, to: "owner@customer.test", organizationId: "a", required, data: template === "weeklyCoaching" ? COACHING : {} });

    expect(res).toEqual({ status: 200, body: { ok: true } });
    expect(mailedTo()).toEqual(["owner@customer.test"]);
    expect(db.rows("usageRecord")[0].emailsSent).toBe(1);
  });

  it.each(["dunning", "paymentFailed"])("%s goes out whatever the allowance, and doesn't use it (CAL-136)", async (template) => {
    seedOrg("a", status);
    const send = (organizationId: string, required?: boolean) =>
      request("POST", "/internal/send-email", { template, to: "owner@customer.test", organizationId, required, data: {} });
    db.seed("organization", { id: "no-plan", status, gdprDeletedAt: null });
    // Any use of the allowance would fail.
    db.failOnce("subscription", "findUnique");

    for (const [org, required] of [["a", undefined], ["a", true], ["no-plan", undefined]] as const) {
      expect(await send(org, required)).toEqual({ status: 200, body: { ok: true } });
    }

    expect(mailedTo()).toEqual(Array(3).fill("owner@customer.test"));
    expect(db.rows("usageRecord")).toEqual([]);
    expect(db.rows("emailLog").filter((l) => l.status === "QUOTA_EXCEEDED")).toEqual([]);
  });

  it("goes out without an organisation", async () => {
    seedOrg("a", status);

    const res = await request("POST", "/internal/send-email", { template: "passwordReset", to: "owner@customer.test", data: {} });

    expect(res.status).toBe(200);
    expect(mailedTo()).toEqual(["owner@customer.test"]);
  });
});

describe("payment emails", () => {
  const send = (template: string, data: Row, organizationId = "a") =>
    request("POST", "/internal/send-email", { template, to: "owner@customer.test", organizationId, data });
  const mail = () => h.smtp.mock.calls[0][0] as { subject: string; html: string };

  it.each(["dunning", "paymentFailed"])("%s: nothing for an organisation being deleted", async (template) => {
    seedOrg("a", "PAST_DUE");
    await prisma.organization.update({ where: { id: "a" }, data: { gdprDeletedAt: new Date() } });
    expect((await send(template, {})).body).toMatchObject({ skipped: true, reason: "ORG_CLOSED" });
    expect(mailedTo()).toEqual([]);
  });

  it.each(["dunning", "paymentFailed"])("%s: the name can't add HTML", async (template) => {
    seedOrg("a", "PAST_DUE");
    await send(template, { name: '<a href="https://evil.test">Bo</a>', billingUrl: "https://app.test/billing" });
    expect(mail().html).toContain("&lt;a href=");
    expect(mail().html).not.toContain('href="https://evil.test"');
    expect(mail().html).toContain('href="https://app.test/billing"');
  });

  it("paymentFailed says what is paused and where to pay", async () => {
    seedOrg("a", "PAST_DUE");
    await send("paymentFailed", { name: "Bo", billingUrl: "https://app.test/billing" });
    expect(mail().subject).toBe("Your Callora payment didn't go through");
    expect(mail().html).toMatch(/Hi Bo[\s\S]*paused until the invoice is paid[\s\S]*Stripe's secure page/);
  });
});

describe("unsubscribing from Callora's own emails (CAL-217)", () => {
  const OPTIONAL = ["welcome", "trialExpiry", "qualifiedLead", "callBack", "weeklyCoaching"];
  const NEEDED = ["passwordReset", "verifyEmail", "dunning", "paymentFailed"];
  const send = (template: string, to = "owner@customer.test") =>
    request("POST", "/internal/send-email", { template, to, organizationId: "a", data: template === "weeklyCoaching" ? COACHING : {} });
  const mail = () => h.smtp.mock.lastCall![0] as { html: string; headers?: Record<string, string> };
  const off = () => db.rows("user").map((u) => u.optionalEmailsOffAt !== null);
  beforeEach(() => {
    seedOrg("a", "ACTIVE");
    db.seed("user",
      { id: "u1", email: "owner@customer.test", optionalEmailsOffAt: null },
      { id: "u2", email: "other@customer.test", optionalEmailsOffAt: null },
    );
  });

  it.each(OPTIONAL)("%s: the link in the footer and the header works, for this person only", async (template) => {
    expect(await send(template)).toEqual({ status: 200, body: { ok: true } });
    const { html, headers } = mail();
    const link = /href="([^"]*\/api\/email\/unsubscribe\?t=[^"]+)"/.exec(html)![1];
    expect(headers).toEqual({ "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(html).not.toMatch(/%%|\/preferences/);

    const { pathname, search } = new URL(link);
    expect((await request("POST", pathname + search)).status).toBe(204);
    expect(off()).toEqual([true, false]);
    // Customers may still email this address, such as in a test of their own campaign.
    expect(db.rows("emailSuppression")).toEqual([]);

    h.smtp.mockClear();
    const used = db.rows("usageRecord")[0].emailsSent;
    for (const each of OPTIONAL) expect((await send(each)).body).toEqual({ ok: true, skipped: true, reason: "UNSUBSCRIBED" });
    expect(mailedTo()).toEqual([]);
    expect(db.rows("usageRecord")[0].emailsSent).toBe(used);
    for (const each of NEEDED) expect((await send(each)).body).toEqual({ ok: true });
    expect((await send("welcome", "other@customer.test")).body).toEqual({ ok: true });
  });

  it.each(NEEDED)("%s has no unsubscribe link", async (template) => {
    await send(template);
    expect(mail().html).not.toMatch(/href="[^"]*(unsubscribe|preferences)|%%/i);
    expect(mail().headers).toBeUndefined();
  });

  it("isn't sent when that can't be checked, or to someone who has no account", async () => {
    expect((await send("welcome", "nobody@customer.test")).body).toMatchObject({ skipped: true });
    // Whoever needs to know is told, such as our operators' own send.
    expect(await request("POST", "/internal/send-email", { template: "welcome", to: "nobody@customer.test", required: true, data: {} })).toEqual({
      status: 409,
      body: { error: "UNSUBSCRIBED" },
    });
    db.failOnce("user", "findUnique");
    expect((await send("welcome")).status).toBe(500);
    expect(mailedTo()).toEqual([]);
  });

  it.each([{ calloraUser: { not: "" } }, { calloraUser: 1 }, { calloraUser: ["u1"] }])("a token with %j is refused", async (payload) => {
    const token = jwt.sign(payload, process.env.NEXTAUTH_SECRET!);
    expect((await request("POST", `/api/email/unsubscribe?t=${token}`)).status).toBe(400);
    expect(off()).toEqual([false, false]);
  });
});

describe("POST /internal/send-email, template names", () => {
  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "qualified_lead", ["passwordReset"], { a: 1 }])(
    "%j is refused and sends nothing (CAL-131)",
    async (template) => {
      const data = { subject: "Your account", html: "<p>Any text</p>" };
      const res = await request("POST", "/internal/send-email", { template, to: "x@victim.test", data });
      expect(res.status).toBe(400);
      expect(mailedTo()).toEqual([]);
    },
  );
});

// ---------------------------------------------------------------------------
// Opt-outs, bounces, complaints and replies
// ---------------------------------------------------------------------------
describe.each(BLOCKED)("incoming, %s", (status) => {
  const SEND_ID = "cmsendaaaaaaaaaaaaaaaaaaa";
  const who = prospect("cold", "a");

  beforeEach(() => {
    seedOrg("a", status);
    db.seed("coldSequence", { id: "cold-a", organizationId: "a", stopOnReply: true, totalReplied: 0 });
    db.seed("coldRecipient", { id: "rcpt-a", sequenceId: "cold-a", organizationId: "a", email: who, status: "ACTIVE", contactId: null, leadId: null });
    db.seed("coldSend", { id: SEND_ID, sequenceId: "cold-a", recipientId: "rcpt-a", organizationId: "a", email: who, status: "SENT" });
  });

  const suppressed = () => db.rows("emailSuppression").map((r) => [r.email, r.reason]);

  it("a reply is stored and queued for classification", async () => {
    const body = JSON.stringify({ type: "email.received", data: { from: who, to: [replyAddressFor(SEND_ID)], subject: "Re", email_id: "mail-1" } });

    const res = await request("POST", "/api/cold-email/inbound/resend", body, svixHeaders(body, { key: INBOUND_KEY, id: "msg_in" }));

    expect(res.body!.matched).toBe(true);
    expect(db.rows("coldReply")).toHaveLength(1);
    expect(h.queueAdd).toHaveBeenCalledTimes(1);
  });

  it("an unsubscribe link records the opt-out", async () => {
    const token = jwt.sign({ recipient: who, orgId: "a" }, process.env.NEXTAUTH_SECRET!);

    expect((await request("POST", `/api/email/unsubscribe?t=${token}`)).status).toBe(204);

    expect(suppressed()).toEqual([[who, "UNSUBSCRIBED"]]);
  });

  it.each([
    ["email.bounced", "BOUNCED", { bounce: { type: "Permanent" } }],
    ["email.complained", "COMPLAINED", {}],
  ])("%s is recorded", async (type, reason, extra) => {
    db.seed("emailLog", { id: "log", organizationId: "a", recipient: who, providerMessageId: "m-1", status: "SENT" });
    const body = JSON.stringify({ type, data: { email_id: "m-1", to: [who], ...extra } });

    const res = await request("POST", "/api/email/webhook/resend", body, svixHeaders(body, { key: EMAIL_KEY, id: `msg_${reason}` }));

    expect(res.status).toBe(200);
    expect(suppressed()).toEqual([[who, reason]]);
    expect(db.row("emailLog", "log")!.status).toBe(reason);
  });
});

// ---------------------------------------------------------------------------
// Paid again
// ---------------------------------------------------------------------------
describe.each(BLOCKED)("after %s, ACTIVE again", (status) => {
  it("sends nothing until a resume, then each person once", async () => {
    seedOrg("a", status);
    seedPool();
    seedAll("a");
    db.seed("emailSend", { id: "before", campaignId: "ec-a", organizationId: "a", email: prospect("one", "a"), status: "SENT" });
    await tick();
    setStatus("a", "ACTIVE");

    await tick();
    await coldJob("a");
    await dispatchJob("a");
    await automationJob("a");
    nothingSent();

    for (const path of ["/cold/cold-a/resume", "/outreach/out-a/resume", "/marketing/campaigns/ec-a/resume"]) {
      expect((await request("POST", path, {}, { "x-org": "a" })).status).toBe(200);
    }
    h.queueAdd.mockClear();
    // The cold job that found it paused pushed the recipient out by five minutes.
    await prisma.coldRecipient.update({ where: { id: "rcpt-a" }, data: { nextSendAt: DUE() } });
    await tick();
    for (const j of queued("send")) await coldSendDispatch({ data: j } as never);
    await dispatchJob("a");
    await tick();

    expect(mailedTo().sort()).toEqual(
      [prospect("cold", "a"), prospect("outreach", "a"), prospect("two", "a")].sort(),
    );
    expect(statuses("a").run).toBe("PAUSED");
  });
});

// ---------------------------------------------------------------------------
// Cross-tenant
// ---------------------------------------------------------------------------
describe.each(BLOCKED)("B is %s, A is active", (status) => {
  const MODELS = ["coldSequence", "coldRecipient", "outreachSequence", "outreachRecipient", "emailCampaign", "emailAutomationRun"];
  const ofB = () =>
    Object.fromEntries(MODELS.map((m) => [m, db.rows(m).filter((r) => r.organizationId === "b")]));

  it("only B's statuses change, and A's mail goes out", async () => {
    seedOrg("a", "ACTIVE");
    seedOrg("b", status);
    seedPool();
    seedAll("a");
    seedAll("b");
    const expected = ofB();
    for (const rows of Object.values(expected)) {
      for (const r of rows) if (r.status === "RUNNING" || r.status === "SENDING") r.status = "PAUSED";
    }

    await tick();
    for (const org of ["a", "b"]) {
      await coldJob(org);
      await dispatchJob(org);
      await automationJob(org);
    }

    expect(ofB()).toEqual(expected);
    expect(mailedTo().sort()).toEqual(["auto", "cold", "one", "outreach", "two"].map((k) => prospect(k, "a")).sort());
    expect(audits().every((a) => a.organizationId === "b")).toBe(true);
    expect(audits()).toHaveLength(4);
    expect(billing.filter((c) => c.endsWith(" b"))).toEqual([]);
  });
});

describe("a cold step queued late", () => {
  it("is not sent twice, and the next step still goes out", async () => {
    seedOrg("a", "ACTIVE");
    seedPool();
    seedCold("a");
    db.seed("coldSequenceStep", { ...db.row("coldSequenceStep", "cstep-a"), id: "cstep2-a", order: 1 });

    await coldJob("a");
    await coldJob("a");
    expect(mailedTo()).toEqual([prospect("cold", "a")]);
    expect(db.rows("coldSend")).toHaveLength(1);

    await coldSendDispatch({ data: { recipientId: "rcpt-a", sequenceId: "cold-a", organizationId: "a", stepId: "cstep2-a" } } as never);
    expect(mailedTo()).toHaveLength(2);
    expect(db.row("coldRecipient", "rcpt-a")!.status).toBe("COMPLETED");
  });
});

describe("pausing", () => {
  it("leaves another organisation's work alone when the ids don't belong together", async () => {
    seedAll("a");
    await pauseColdSequence("b", "cold-a");
    await pauseEmailCampaign("b", "ec-a", ["SENDING"]);
    await pauseAutomationRuns("b");
    expect(statuses("a")).toEqual({ cold: "RUNNING", outreach: "RUNNING", campaign: "SENDING", run: "RUNNING" });
    expect(audits()).toEqual([]);
  });

  it("stands when the audit row can't be written, and the rest is paused too", async () => {
    seedOrg("a", "SUSPENDED");
    seedAll("a");
    db.failOnce("auditLog", "create");
    await pauseBlockedOrgs();
    expect(statuses("a")).toEqual(PAUSED);
    expect(audits()).toHaveLength(3);
  });
});
