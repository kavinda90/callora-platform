/**
 * CAL-126 (criteria 19 to 21) — cold and outreach email stay off unless
 * `COLD_EMAIL_SENDING_ENABLED` is `true`: nothing reaches Resend and nothing is
 * reserved, charged or generated; running work with an email step is paused and
 * starts again only on Resume. Call-only outreach runs as before. Marketing
 * campaigns can't be started, whatever the switch says.
 *
 * Real routes and workers, real shared quota code on a fake database. Resend,
 * Gemini, billing, calling and the queues are fakes.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import express, { type Router } from "express";
import { readdirSync, readFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, relative } from "node:path";
import { prisma } from "@callora/shared";
import coldRouter from "../routes/coldEmailSequences.js";
import outreachRouter from "../routes/outreachSequences.js";
import marketingRouter from "../routes/emailMarketing.js";
import { coldSequenceTick } from "../workers/coldSequenceTickWorker.js";
import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { dispatchAdhocColdSend } from "../workers/coldSendAdhoc.js";
import { pauseOutreachSequence } from "../lib/pauseBlockedOrgs.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  process.env.BILLING_SERVICE_URL = "http://billing.test";
  process.env.CALLING_SERVICE_URL = "http://calling.test";
  process.env.COLD_EMAIL_TRACK_SECRET = "cal126-track-secret-0123456789abcdef";
  return {
    resend: vi.fn(async (_mail: { to: string }) => ({ id: "re-1" })),
    gemini: vi.fn(async (_prompt: unknown) => ({
      response: { text: () => "Nice shop.", usageMetadata: { totalTokenCount: 10 } },
    })),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    verifyAndCache: vi.fn(async (_email: string) => ({ result: "VALID" })),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  // The fake has no `coldSequence.steps` relation, which cold launch includes.
  const findFirst = async ({ include, ...args }: any) => {
    const row = await fake.coldSequence.findFirst(args);
    if (!row || !include?.steps) return row;
    return { ...row, steps: await fake.coldSequenceStep.findMany({ where: { sequenceId: row.id } }) };
  };
  const coldSequence = new Proxy({}, { get: (_t, op: string) => (op === "findFirst" ? findFirst : fake.coldSequence[op]) });
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: new Proxy(fake, { get: (target, model: string) => (model === "coldSequence" ? coldSequence : target[model]) }),
    isOrgClosed: quota.isOrgClosed,
    isOrgBlocked: quota.isOrgBlocked,
    findBlockedOrgs: quota.findBlockedOrgs,
    meterAndCharge: quota.meterAndCharge,
    QuotaExceededError: quota.QuotaExceededError,
  };
});
vi.mock("../lib/resendClient.js", () => ({ sendResendEmail: h.resend, ResendError: class extends Error {} }));
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: h.gemini };
    }
  },
}));
vi.mock("../config.js", () => ({ getServiceSecret: async () => "dummy" }));
vi.mock("../lib/emailVerifier.js", () => ({ verifyAndCache: h.verifyAndCache, isSendable: () => true }));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], email: "u@u.test", role: "ADMIN" };
    next();
  },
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
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string): void;
  after(model: string, op: string, fn: () => void): void;
}
const db = prisma as unknown as FakeDb;

const realFetch = globalThis.fetch;
const billing: string[] = [];
const dials: Row[] = [];
vi.stubGlobal("fetch", async (input: any, init?: any) => {
  const url = String(input);
  if (url.startsWith("http://billing.test")) {
    billing.push(url.slice("http://billing.test".length));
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
  app.use(express.json());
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

const SWITCH = "COLD_EMAIL_SENDING_ENABLED";
/** `undefined` removes the variable. */
const setSwitch = (value: string | undefined) => void vi.stubEnv(SWITCH, value as string);

beforeEach(() => {
  setSwitch(undefined);
  db.reset();
  billing.length = 0;
  dials.length = 0;
  for (const f of [h.resend, h.gemini, h.queueAdd, h.verifyAndCache]) f.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

// ---------------------------------------------------------------------------
// Seeds: every id ends in the organisation's, so two can live side by side.
// ---------------------------------------------------------------------------
const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };
/** No day is a sending day. */
const CLOSED = { sendingDays: [] as number[] };
const BODY = "<p>Hello there, a short note about your business.</p>";
const VERIFIED = { spfVerified: true, dkimVerified: true, dmarcVerified: true };
const DUE = () => new Date(Date.now() - 1000);
const LATER = () => new Date(Date.now() + 24 * 60 * 60 * 1000);
const prospect = (kind: string, org: string) => `${kind}@${org}.prospect.test`;

function seedOrg(org: string) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: null, maxGeminiTokensPerMonth: null });
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
function seedPool() {
  db.seed("coldEmailDomain", { id: "pool", status: "ACTIVE", ...VERIFIED, organizationId: null, cooldownUntil: null, sentToday: 0, dailyCapCurrent: 100, rotationWeight: 1 });
  db.seed("coldEmailSender", { id: "snd", domainId: "pool", status: "ACTIVE", fromEmail: "hi@pool.test", replyToEmail: null, sentToday: 0, dailyCap: 100 });
}
function seedCold(org: string, opts: { nextSendAt?: Date; status?: string } = {}) {
  db.seed("coldSequence", { id: `cold-${org}`, organizationId: org, name: "Cold", status: opts.status ?? "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("coldSequenceStep", { id: `cstep-${org}`, sequenceId: `cold-${org}`, order: 0, waitDays: 0, subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: true });
  db.seed("coldRecipient", { id: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, email: prospect("cold", org), status: "ACTIVE", currentStep: 0, nextSendAt: opts.nextSendAt ?? DUE(), vars: {} });
}
type Kind = "EMAIL" | "CALL" | "WAIT";
interface OutreachSeed {
  kinds?: Kind[];
  at?: Date;
  status?: string;
  email?: string | null;
  window?: Row;
}
function seedOutreach(org: string, opts: OutreachSeed = {}) {
  db.seed("outreachSequence", { id: `out-${org}`, organizationId: org, status: opts.status ?? "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW, ...opts.window });
  (opts.kinds ?? ["EMAIL"]).forEach((kind, order) =>
    db.seed("outreachStep", { id: `ostep${order}-${org}`, sequenceId: `out-${org}`, order, waitDays: 0, kind, subjectTemplate: "Quick question", bodyTemplate: BODY, textBodyTemplate: null, useAiOpener: true, callPrompt: "hi", callMaxDurationSec: 60 }),
  );
  db.seed("outreachRecipient", { id: `orcpt-${org}`, sequenceId: `out-${org}`, organizationId: org, email: opts.email === undefined ? prospect("outreach", org) : opts.email, phone: "+15550100100", status: "ACTIVE", currentStep: 0, nextActionAt: opts.at ?? DUE(), vars: {} });
}

const tick = async () => {
  await coldSequenceTick({} as never);
  await outreachTick({} as never);
};
const coldJob = (org: string) =>
  coldSendDispatch({ data: { recipientId: `rcpt-${org}`, sequenceId: `cold-${org}`, organizationId: org, stepId: `cstep-${org}` } } as never);
const queued = () => h.queueAdd.mock.calls.map((c) => c[1] as Row);
const mailedTo = () => h.resend.mock.calls.map((c) => c[0].to).sort();
/** No request to Resend, Gemini, billing or calling, nothing queued, sent, stored or metered. */
function nothingHappened() {
  expect(mailedTo()).toEqual([]);
  expect(h.gemini).not.toHaveBeenCalled();
  expect(billing).toEqual([]);
  expect(dials).toEqual([]);
  expect(h.queueAdd).not.toHaveBeenCalled();
  expect(db.rows("coldSend")).toEqual([]);
  expect(db.rows("usageRecord")).toEqual([]);
}
const recipients = () => [db.rows("coldRecipient"), db.rows("outreachRecipient")];
const coldStatus = (org: string) => db.row("coldSequence", `cold-${org}`)!.status;
const outStatus = (org: string) => db.row("outreachSequence", `out-${org}`)!.status;
const audits = () => db.rows("auditLog").map(({ id: _id, createdAt: _at, ...rest }) => rest);
const auditRow = (org: string, entity: string, entityId: string) => ({
  actorType: "SYSTEM",
  actorId: "system",
  organizationId: org,
  targetOrganizationId: org,
  action: "WORK_PAUSED_COLD_EMAIL_OFF",
  entity,
  entityId,
  metadata: undefined,
});

async function post(path: string, org = "a", body: unknown = {}) {
  const res = await realFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-org": org },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Row };
}

const COLD_OFF = {
  status: 409,
  body: { error: "cold_email_off", explanation: "Cold email isn't available yet. Sequences with an email step can't start." },
};

// ---------------------------------------------------------------------------
// Criterion 19
// ---------------------------------------------------------------------------
describe.each([undefined, "", "false", "1", "TRUE", " true"])("switch %j is off", (value) => {
  beforeEach(() => {
    setSwitch(value);
    seedOrg("a");
    seedPool();
  });

  it("two ticks pause both kinds with one audit row each, and do nothing else", async () => {
    seedCold("a");
    seedOutreach("a");
    const before = recipients();

    await tick();
    await tick();

    expect([coldStatus("a"), outStatus("a")]).toEqual(["PAUSED", "PAUSED"]);
    expect(audits()).toEqual([auditRow("a", "ColdSequence", "cold-a"), auditRow("a", "OutreachSequence", "out-a")]);
    expect(recipients()).toEqual(before);
    nothingHappened();
  });

  it("a queued job sends and stores nothing, and pauses its sequence", async () => {
    seedCold("a");
    const before = recipients();

    await coldJob("a");
    await coldJob("a");

    expect(coldStatus("a")).toBe("PAUSED");
    expect(audits()).toEqual([auditRow("a", "ColdSequence", "cold-a")]);
    expect(recipients()).toEqual(before);
    nothingHappened();
  });

  it("the outreach sender refuses before it reads or writes anything", async () => {
    seedOutreach("a");

    const result = await dispatchAdhocColdSend({
      organizationId: "a",
      recipientEmail: prospect("outreach", "a"),
      vars: {},
      subjectTemplate: "Quick question",
      bodyTemplate: BODY,
      textBodyTemplate: null,
      useAiOpener: true,
      outreachRecipientId: "orcpt-a",
      outreachSequenceId: "out-a",
      stepOrder: 0,
    });

    expect(result).toEqual({ kind: "refused", retry: "soon", error: "cold_email_off" });
    expect(db.writes).toEqual([]);
    nothingHappened();
  });

  it.each([
    ["/cold/cold-a/launch", "DRAFT"],
    ["/cold/cold-a/resume", "PAUSED"],
    ["/outreach/out-a/launch", "DRAFT"],
    ["/outreach/out-a/resume", "PAUSED"],
  ])("%s answers 409 and changes nothing", async (path, status) => {
    seedCold("a", { status });
    seedOutreach("a", { status, kinds: ["CALL", "EMAIL"] });
    const before = db.snapshot();

    expect(await post(path)).toEqual(COLD_OFF);

    expect(db.snapshot()).toEqual(before);
    expect(h.verifyAndCache).not.toHaveBeenCalled();
    nothingHappened();
  });
});

describe("off: what is paused", () => {
  beforeEach(() => {
    seedOrg("a");
    seedOrg("b");
    seedPool();
  });

  it("work with nothing due until tomorrow", async () => {
    seedCold("a", { nextSendAt: LATER() });
    seedOutreach("a", { at: LATER() });

    await coldSequenceTick({} as never);

    expect([coldStatus("a"), outStatus("a")]).toEqual(["PAUSED", "PAUSED"]);
  });

  it("every organisation's, each with its own audit row", async () => {
    seedCold("a");
    seedCold("b");

    await coldSequenceTick({} as never);

    expect(audits()).toEqual([auditRow("a", "ColdSequence", "cold-a"), auditRow("b", "ColdSequence", "cold-b")]);
  });

  it("not the hidden shadow sequences, drafts or finished ones", async () => {
    db.seed("coldSequence", { id: "osh_1", organizationId: "a", name: "__outreach_shadow__", status: "RUNNING", deletedAt: null });
    seedCold("a", { status: "COMPLETED" });
    seedOutreach("a", { status: "DRAFT" });

    await tick();

    expect(db.row("coldSequence", "osh_1")!.status).toBe("RUNNING");
    expect([coldStatus("a"), outStatus("a")]).toEqual(["COMPLETED", "DRAFT"]);
    expect(audits()).toEqual([]);
  });

  it("a call before the email step is not dialled", async () => {
    seedOutreach("a", { kinds: ["CALL", "EMAIL"] });

    await outreachTick({} as never);

    expect(outStatus("a")).toBe("PAUSED");
    nothingHappened();
  });

  it("a recipient without an email address is not moved on to the call", async () => {
    seedOutreach("a", { kinds: ["EMAIL", "CALL"], email: null });
    const before = recipients();

    await outreachTick({} as never);
    await outreachTick({} as never);

    expect(recipients()).toEqual(before);
    nothingHappened();
  });

  it.each([
    ["with no email address", { email: null }],
    ["outside its sending window", { window: CLOSED }],
  ])("an email step added after the scan, recipient %s: paused at the same step", async (_n, opts) => {
    seedOutreach("a", { kinds: ["CALL"], ...opts });
    // The step turns into an email step after the tick has read who is due.
    db.after("outreachRecipient", "findMany", () =>
      void prisma.outreachStep.update({ where: { id: "ostep0-a" }, data: { kind: "EMAIL" } }),
    );
    const before = recipients();

    await outreachTick({} as never);

    expect(outStatus("a")).toBe("PAUSED");
    expect(audits()).toEqual([auditRow("a", "OutreachSequence", "out-a")]);
    expect(recipients()).toEqual(before);
    nothingHappened();
  });

  it.each(["coldSequence", "outreachSequence"])("a tick that can't read %s ends without sending or dialling", async (model) => {
    seedCold("a");
    seedOutreach("b", { kinds: ["CALL"] });
    // The first `findMany` of each is the blocked-organisation pause (CAL-124).
    db.after(model, "findMany", () => db.failOnce(model, "findMany"));

    await expect(outreachTick({} as never)).rejects.toThrow("database unavailable");

    nothingHappened();
  });
});

describe("off: calls and waits", () => {
  beforeEach(() => seedOrg("a"));

  it("a call-only sequence launches and dials", async () => {
    seedOutreach("a", { status: "DRAFT", kinds: ["WAIT", "CALL"] });
    db.seed("outreachRecipient", { id: "new", sequenceId: "out-a", organizationId: "a", phone: "+15550100101", status: "PENDING", currentStep: 1, nextActionAt: null, vars: {} });

    expect((await post("/outreach/out-a/launch")).status).toBe(200);
    await tick();

    expect(dials.map((d) => d.organizationId)).toEqual(["a"]);
    expect(outStatus("a")).toBe("RUNNING");
    expect(audits().map((a) => a.action)).not.toContain("WORK_PAUSED_COLD_EMAIL_OFF");
  });

  it("a call-only sequence resumes and dials", async () => {
    seedOutreach("a", { status: "PAUSED", kinds: ["CALL"] });

    expect((await post("/outreach/out-a/resume")).status).toBe(200);
    await tick();

    expect(dials).toHaveLength(1);
  });
});

describe("off: another organisation's sequence", () => {
  it.each(["/cold/cold-a/launch", "/cold/cold-a/resume", "/outreach/out-a/launch", "/outreach/out-a/resume"])(
    "%s is still 404",
    async (path) => {
      seedCold("a", { status: "PAUSED" });
      seedOutreach("a", { status: "PAUSED" });
      const before = db.snapshot();

      expect(await post(path, "b")).toEqual({ status: 404, body: { error: "not_found" } });
      expect(db.snapshot()).toEqual(before);
    },
  );
});

// ---------------------------------------------------------------------------
// Criterion 20
// ---------------------------------------------------------------------------
describe("switched on", () => {
  beforeEach(() => {
    seedOrg("a");
    seedPool();
    seedCold("a");
    seedOutreach("a");
  });

  it("control: two ticks and the queued job send once each", async () => {
    setSwitch("true");

    await tick();
    for (const j of queued()) await coldSendDispatch({ data: j } as never);
    await tick();

    expect(mailedTo()).toEqual([prospect("cold", "a"), prospect("outreach", "a")]);
    expect(audits()).toEqual([]);
  });

  it("after it was off, nothing sends or dials until Resume, then each person once", async () => {
    await tick();
    await coldJob("a");
    setSwitch("true");

    await tick();
    await tick();
    await coldJob("a");
    nothingHappened();

    for (const path of ["/cold/cold-a/resume", "/outreach/out-a/resume"]) {
      expect((await post(path)).status).toBe(200);
    }
    // The cold job that found it paused pushed the recipient out by five minutes.
    await prisma.coldRecipient.update({ where: { id: "rcpt-a" }, data: { nextSendAt: DUE() } });
    await tick();
    for (const j of queued()) await coldSendDispatch({ data: j } as never);
    await tick();

    expect(mailedTo()).toEqual([prospect("cold", "a"), prospect("outreach", "a")]);
    expect(dials).toEqual([]);
  });

  it("launch works", async () => {
    setSwitch("true");
    seedCold("c", { status: "DRAFT" });
    seedOutreach("c", { status: "DRAFT" });
    db.seed("coldRecipient", { id: "p", sequenceId: "cold-c", organizationId: "c", email: "p@c.test", status: "PENDING" });

    expect((await post("/cold/cold-c/launch", "c")).status).toBe(200);
    expect((await post("/outreach/out-c/launch", "c")).status).toBe(200);
    expect([coldStatus("c"), outStatus("c")]).toEqual(["RUNNING", "RUNNING"]);
  });
});

// ---------------------------------------------------------------------------
// Criterion 21
// ---------------------------------------------------------------------------
describe.each([undefined, "true"])("campaigns, switch %j", (value) => {
  const UNAVAILABLE = {
    status: 409,
    body: { error: "email_campaigns_unavailable", explanation: "Email campaigns aren't available yet." },
  };

  it.each([
    ["send", "DRAFT"],
    ["schedule", "DRAFT"],
    ["resume", "PAUSED"],
  ])("%s answers 409, leaves the campaign and queues nothing", async (action, status) => {
    setSwitch(value);
    db.seed("emailCampaign", { id: "ec", organizationId: "a", status, fromEmail: "ann@a.test" });
    const before = db.snapshot();

    // More than the send limiter allows, so it is never reached.
    for (let i = 0; i < 4; i++) {
      expect(await post(`/marketing/campaigns/ec/${action}`, "a", { scheduledAt: LATER().toISOString() })).toEqual(UNAVAILABLE);
    }

    expect(db.snapshot()).toEqual(before);
    nothingHappened();
  });
});

// ---------------------------------------------------------------------------
// A new sender can't forget the switch
// ---------------------------------------------------------------------------
describe("gaps found in the security review", () => {
  it("off: an email step added right after the pause stops the calls of that tick too", async () => {
    setSwitch(undefined);
    seedOrg("a");
    seedOutreach("a", { kinds: ["CALL"] });
    // The first read belongs to the check for blocked organisations, the second to the pause.
    db.after("outreachSequence", "findMany", () =>
      db.after("outreachSequence", "findMany", () =>
        db.seed("outreachStep", { id: "late", sequenceId: "out-a", order: 1, waitDays: 0, kind: "EMAIL" })));
    await outreachTick({} as never);
    expect(dials).toEqual([]);
    await outreachTick({} as never);
    expect(outStatus("a")).toBe("PAUSED");
  });

  it("off: the cold tick queues nothing, even for a sequence started during the pause", async () => {
    setSwitch(undefined);
    seedOrg("a");
    seedPool();
    seedCold("a", { status: "PAUSED" });
    db.after("outreachSequence", "findMany", () =>
      db.after("outreachSequence", "findMany", () =>
        void prisma.coldSequence.update({ where: { id: "cold-a" }, data: { status: "RUNNING" } })));
    await coldSequenceTick({} as never);
    expect(coldStatus("a")).toBe("RUNNING");
    expect(queued()).toEqual([]);
  });

  it("on: the cold tick never sends for a hidden outreach helper", async () => {
    setSwitch("true");
    seedOrg("a");
    seedPool();
    seedCold("a");
    await prisma.coldSequence.update({ where: { id: "cold-a" }, data: { name: "__outreach_shadow__" } });
    await coldSequenceTick({} as never);
    expect(queued()).toEqual([]);
  });

  it("a pause never touches another organisation's outreach sequence", async () => {
    seedOrg("a");
    seedOutreach("a");
    await pauseOutreachSequence("b", "out-a");
    expect(outStatus("a")).toBe("RUNNING");
    expect(audits()).toEqual([]);
  });
});

it("every file that uses sendResendEmail asks coldSendingEnabled()", () => {
  const src = join(__dirname, "..");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      if (e.name === "__tests__") return [];
      const path = join(dir, e.name);
      return e.isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });
  const users = files(src)
    .filter((f) => relative(src, f) !== join("lib", "resendClient.ts"))
    .filter((f) => /\bsendResendEmail\b/.test(readFileSync(f, "utf8")));

  expect(users.map((f) => relative(src, f)).sort()).toEqual([
    join("workers", "coldSendAdhoc.ts"),
    join("workers", "coldSendWorker.ts"),
  ]);
  for (const f of users) expect(readFileSync(f, "utf8"), relative(src, f)).toContain("coldSendingEnabled(");
});
