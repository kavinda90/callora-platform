/**
 * CAL-157, CAL-169 — an automation sends each email once, never shortens a wait
 * and never gets stuck. Real worker, timer, routes, claims and quota on a fake
 * database; SMTP and the queues are fakes. Kills and real concurrency are checked
 * against Postgres in tests/integration.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "@callora/shared";
import { emailAutomationTick } from "../workers/emailAutomationWorker.js";
import { SpendCapWaitError } from "../lib/email.js";
import { emailSweep } from "../workers/emailSweep.js";
import marketingRouter, { enqueueAutomationRun } from "../routes/emailMarketing.js";
import { validateAutomationSequence } from "../routes/emailMarketing/automationSchema.js";

const h = vi.hoisted(() => {
  process.env.SMTP_HOST = "smtp.test";
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    smtp: vi.fn(async (_mail: unknown) => ({ messageId: "smtp-1" })),
    verify: vi.fn(async () => true),
    cap: vi.fn(),
    release: vi.fn(async () => undefined),
    queueAdd: vi.fn(async (..._a: unknown[]) => undefined),
    reportError: vi.fn(),
    /** Stand-ins for the two signals of a shutdown. */
    shutdown: { stopping: new AbortController(), giveUp: new AbortController() },
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => {
  const quota = await vi.importActual<any>("../../../../shared/src/quota/index");
  const fake = (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb();
  return {
    ...(await vi.importActual<object>("@callora/shared")),
    prisma: (await vi.importActual<any>("./helpers/jsonPath")).withJsonPath(fake),
    isOrgBlocked: quota.isOrgBlocked,
    QuotaExceededError: quota.QuotaExceededError,
    reportError: h.reportError,
    get stopping() {
      return h.shutdown.stopping.signal;
    },
    get giveUp() {
      return h.shutdown.giveUp.signal;
    },
  };
});
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.smtp, verify: h.verify }) } }));
vi.mock("../lib/coldEmailBilling.js", () => ({ assertColdEmailSpendCap: h.cap, releaseColdEmailSpend: h.release }));
vi.mock("../lib/marketingSwitches.js", () => ({ EMAIL_CAMPAIGNS_ENABLED: true, EMAIL_AUTOMATIONS_ENABLED: true }));
vi.mock("../lib/queue.js", () => ({
  emailAutomationQueue: { add: h.queueAdd },
  emailCampaignQueue: { add: h.queueAdd, getJobs: async () => [] },
}));
vi.mock("../middleware/requireAuth.js", () => ({
  authenticate: (req: any, _res: unknown, next: () => void) => {
    req.user = { userId: "u", organizationId: req.headers["x-org"], role: "ADMIN" };
    next();
  },
}));

type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string, values: unknown[]) => unknown): void;
};

const TO = "Jane@Prospect.test";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SEND = { kind: "SEND_EMAIL", templateId: "tpl" };
const TWO = [SEND, SEND];

function seedOrg(org: string, maxEmails: number | null = null) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: maxEmails });
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
function seed(sequence: Row[] = [SEND], { context = {}, maxEmails = null as number | null } = {}) {
  seedOrg("a", maxEmails);
  db.seed("emailAutomation", { id: "au", organizationId: "a", sequence, active: true });
  db.seed("emailAutomationRun", {
    id: "run", automationId: "au", organizationId: "a", contactId: null, status: "RUNNING", currentStep: 0,
    context: { email: TO, _next: { at: Date.now() - 1, tries: 0 }, ...context },
  });
  db.seed("emailTemplate", { id: "tpl", organizationId: "a", deletedAt: null, subject: "Hello", htmlBody: "<p>Hello</p>" });
}

const tick = () => emailAutomationTick({ data: { runId: "run" } } as never);
const run = () => db.row("emailAutomationRun", "run")!;
const state = () => [run().status, run().currentStep];
const next = () => run().context._next as { at: number; tries: number };
const due = () =>
  prisma.emailAutomationRun.updateMany({
    where: { id: "run" },
    data: { context: { ...run().context, _next: { ...next(), at: Date.now() - 1 } } },
  });
const again = async () => {
  await due();
  await tick();
};
const attempts = () => db.rows("contactAttempt").map((a) => [a.stepKey, a.state]);
const units = () => db.rows("usageRecord").reduce((n, r) => n + r.emailsSent, 0);
const logs = () => db.rows("emailLog").map((r) => r.status);
const requests = () => h.smtp.mock.calls.length;
const smtpError = (responseCode: number) =>
  Object.assign(new Error(`private ${TO}`), { responseCode, command: "RCPT TO" });
const claim = (state: string) =>
  db.seed("contactAttempt", { id: "att", organizationId: "a", channel: "EMAIL", stepKey: "automation:run:0", state, units: 1, claimedAt: new Date() });

const printed: unknown[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(marketingRouter);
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
});
beforeEach(() => {
  db.reset();
  printed.length = 0;
  h.smtp.mockReset().mockResolvedValue({ messageId: "smtp-1" });
  h.verify.mockReset().mockResolvedValue(true);
  h.queueAdd.mockClear();
  h.cap.mockReset().mockResolvedValue({ ok: true, reservedAt: new Date() });
  h.release.mockClear();
  h.reportError.mockClear();
  h.shutdown = { stopping: new AbortController(), giveUp: new AbortController() };
});

describe("a send step", () => {
  it("claims, sends, logs and moves the run on; nothing is queued", async () => {
    seed(TWO);
    await tick();

    expect(requests()).toBe(1);
    expect(attempts()).toEqual([["automation:run:0", "ACCEPTED"]]);
    expect(units()).toBe(1);
    expect(logs()).toEqual(["SENT"]);
    expect(state()).toEqual(["RUNNING", 1]);
    expect(next().tries).toBe(0);
    expect(next().at).toBeLessThanOrEqual(Date.now());
    expect(h.queueAdd).not.toHaveBeenCalled();

    await tick();
    expect(state()).toEqual(["COMPLETED", 2]);
    expect(attempts()).toHaveLength(2);
    expect(units()).toBe(2);
  });

  it("the run is verified against the mail server before anything is claimed", async () => {
    seed();
    h.verify.mockImplementation(async () => {
      expect(db.rows("contactAttempt")).toEqual([]);
      return true;
    });
    await tick();
    expect(h.verify).toHaveBeenCalledTimes(1);
  });

  it("no internal key reaches the merge tags", async () => {
    seed([SEND], { context: { _secret: "s", city: "Kandy" } });
    await prisma.emailTemplate.updateMany({ where: { id: "tpl" }, data: { htmlBody: "[{{_next.at}}{{_next}}{{_secret}}]{{city}}" } });
    await tick();
    expect((h.smtp.mock.calls[0][0] as { html: string }).html).toMatch(/^\[\]Kandy\n/);
  });

  it("two copies at once: one takes the run, one email", async () => {
    seed(TWO);
    await Promise.all([tick(), tick()]);
    expect(requests()).toBe(1);
    expect(units()).toBe(1);
    expect(state()).toEqual(["RUNNING", 1]);
  });

  it.each([
    ["not due yet", { _next: { at: Date.now() + DAY, tries: 0 } }],
    ["from before claims, without a time", { _next: undefined }],
  ])("a run %s is left alone", async (_name, context) => {
    seed([SEND], { context });
    const before = run();
    await tick();
    expect(run()).toEqual(before);
    expect(requests()).toBe(0);
  });

  it("changed between the read and the take: left alone", async () => {
    seed();
    db.after("emailAutomationRun", "findUnique", () =>
      void prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { currentStep: 1 } }),
    );
    await tick();
    expect(requests()).toBe(0);
    expect(next().tries).toBe(0);
  });

  it("taken by another copy between the read and the take: not taken again", async () => {
    seed();
    const theirs = { at: Date.now() + 2 * MINUTE, tries: 1 };
    db.after("emailAutomationRun", "findUnique", () =>
      void prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { context: { email: TO, _next: theirs } } }),
    );
    await tick();
    expect(next()).toEqual(theirs);
    expect(h.verify).not.toHaveBeenCalled();
    expect(requests()).toBe(0);
  });

  it("paused while the mail server has it: logged, and the run stays paused", async () => {
    seed(TWO);
    h.smtp.mockImplementation(async () => {
      await prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { status: "PAUSED" } });
      return { messageId: "m" };
    });
    await tick();
    expect(state()).toEqual(["PAUSED", 0]);
    expect(logs()).toEqual(["SENT"]);
    expect(attempts()).toEqual([["automation:run:0", "ACCEPTED"]]);
  });
});

it("the email has an unsubscribe link and the one-click header (CAL-127)", async () => {
  seed();
  await tick();
  const mail = h.smtp.mock.calls[0][0] as { html: string; headers: Record<string, string> };
  const url = /href="([^"]+)"/.exec(mail.html)![1];
  expect(mail.headers).toEqual({ "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  const token = decodeURIComponent(url.split("/api/email/unsubscribe?t=")[1]);
  expect(jwt.verify(token, process.env.NEXTAUTH_SECRET!)).toMatchObject({ recipient: TO, orgId: "a" });
});

describe("the spend cap (CAL-128)", () => {
  it("reserved before the claim, and kept for a sent email", async () => {
    seed();
    h.cap.mockImplementation(async () => {
      expect(attempts()).toEqual([]);
      return { ok: true, reservedAt: new Date() };
    });
    await tick();
    expect([h.cap.mock.calls, h.release.mock.calls.length, requests()]).toEqual([[["a"]], 0, 1]);
  });

  it("asked before midnight and answered after it: waits only until that midnight", () => {
    expect(new SpendCapWaitError(new Date("2026-12-27T23:59:58Z")).until).toBe(Date.parse("2026-12-28T00:00:00Z"));
  });

  it("paused while billing is asked: the wait changes nothing", async () => {
    seed();
    h.cap.mockImplementationOnce(async () => {
      await prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { status: "PAUSED" } });
      return { ok: false, scope: "daily" };
    });
    await tick();
    expect([state(), next().tries]).toEqual([["PAUSED", 0], 1]);
  });

  it("sent, but saving fails: nothing is given back", async () => {
    seed();
    h.smtp.mockImplementationOnce(async () => {
      for (let i = 0; i < 3; i++) db.failOnce("emailLog", "create", new Error("db"));
      return { messageId: "smtp-1" };
    });
    await tick();
    expect([requests(), attempts(), h.release.mock.calls.length]).toEqual([1, [["automation:run:0", "CLAIMED"]], 0]);
  });

  it("the day's is used up: nothing sent, no try counted, sent the next day", async () => {
    seed();
    h.cap.mockResolvedValueOnce({ ok: false, scope: "daily" });
    await tick();
    expect([requests(), attempts(), units(), logs(), state()]).toEqual([0, [], 0, [], ["RUNNING", 0]]);
    expect(next()).toEqual({ at: new Date().setUTCHours(24, 0, 0, 0), tries: 0 });
    await again();
    expect([requests(), state()]).toEqual([1, ["COMPLETED", 1]]);
  });

  it.each(["monthly", "trial"])("the %s one is used up: logged, and the run goes on", async (scope) => {
    seed(TWO);
    h.cap.mockResolvedValueOnce({ ok: false, scope });
    await tick();
    expect([requests(), attempts(), logs(), state()]).toEqual([0, [], ["SPEND_CAP"], ["RUNNING", 1]]);
  });

  it("can't be checked: nothing claimed, tried again later", async () => {
    seed();
    h.cap.mockRejectedValueOnce(new Error("billing is down"));
    await tick();
    expect([requests(), attempts(), state(), next().tries]).toEqual([0, [], ["RUNNING", 0], 1]);
  });

  it.each([
    ["opted out", () => db.seed("emailSuppression", { email: TO.toLowerCase(), organizationId: "a", reason: "UNSUBSCRIBED" }), 1],
    ["refused for good", () => h.smtp.mockRejectedValueOnce(smtpError(550)), 1],
    ["refused for now", () => h.smtp.mockRejectedValueOnce(smtpError(450)), 1],
    ["result unknown", () => h.smtp.mockRejectedValueOnce(new Error("connection lost")), 0],
  ])("%s: given back %#", async (_what, arrange, times) => {
    seed();
    arrange();
    await tick();
    expect(h.release).toHaveBeenCalledTimes(times);
  });
});

describe("the mail server's answer", () => {
  it.each([
    ["a cut connection", Object.assign(new Error(`private ${TO}`), { code: "ECONNECTION", command: "CONN" })],
    ["a timeout", Object.assign(new Error(`private ${TO}`), { code: "ETIMEDOUT" })],
  ])("%s: the run is UNKNOWN, the unit stays, no later email", async (_name, error) => {
    seed(TWO);
    h.smtp.mockRejectedValue(error);
    await tick();
    await tick();
    expect(state()).toEqual(["UNKNOWN", 0]);
    expect(requests()).toBe(1);
    expect(attempts()).toEqual([["automation:run:0", "UNKNOWN"]]);
    expect(units()).toBe(1);
    expect(logs()).toEqual(["UNKNOWN"]);
    expect(JSON.stringify(printed)).not.toContain("Prospect");
  });

  it("refused for good: FAILED, no unit, no later email, the text is not kept", async () => {
    seed(TWO);
    h.smtp.mockRejectedValue(smtpError(550));
    await tick();
    await tick();
    expect(state()).toEqual(["FAILED", 0]);
    expect(requests()).toBe(1);
    expect(units()).toBe(0);
    expect(db.rows("emailLog").map((r) => [r.status, r.error])).toEqual([["FAILED", "smtp_550"]]);
    expect(JSON.stringify(printed)).not.toContain("Prospect");
    expect(h.reportError).not.toHaveBeenCalled();
  });

  it("try later: nothing held or charged, then sent once", async () => {
    seed();
    h.smtp.mockRejectedValueOnce(smtpError(451));
    await tick();
    expect(state()).toEqual(["RUNNING", 0]);
    expect(next().tries).toBe(1);
    expect(attempts()).toEqual([["automation:run:0", "RELEASED"]]);
    expect(units()).toBe(0);
    expect(logs()).toEqual([]);

    await again();
    expect(state()).toEqual(["COMPLETED", 1]);
    expect(requests()).toBe(2);
    expect(units()).toBe(1);
    expect(logs()).toEqual(["SENT"]);
  });
});

describe("a claim from an earlier try", () => {
  it.each([
    ["CLAIMED", ["RUNNING", 0], []],
    ["ACCEPTED", ["COMPLETED", 1], []],
    ["UNKNOWN", ["UNKNOWN", 0], ["UNKNOWN"]],
  ])("%s: not sent again", async (claimed, expected, logged) => {
    seed();
    claim(claimed);
    // Nothing is asked of a mail server that is down.
    h.verify.mockRejectedValue(new Error("down"));
    await tick();
    expect(state()).toEqual(expected);
    expect(logs()).toEqual(logged);
    expect(requests()).toBe(0);
  });

  it("UNKNOWN, and the template is gone since: still the last one", async () => {
    seed(TWO);
    claim("UNKNOWN");
    await prisma.emailTemplate.updateMany({ where: { id: "tpl" }, data: { deletedAt: new Date() } });
    await tick();
    expect(state()).toEqual(["UNKNOWN", 0]);
  });

  it("the result can't be saved: the claim expires and the person isn't mailed again", async () => {
    seed(TWO);
    for (let i = 0; i < 3; i++) db.failOnce("contactAttempt", "updateMany");
    await tick();
    expect(state()).toEqual(["RUNNING", 0]);
    expect(attempts()).toEqual([["automation:run:0", "CLAIMED"]]);

    await prisma.contactAttempt.updateMany({ where: {}, data: { claimedAt: new Date(0) } });
    await emailSweep();
    await again();
    expect(state()).toEqual(["UNKNOWN", 0]);
    expect(requests()).toBe(1);
  });
});

describe("a shutdown (CAL-064)", () => {
  it("given up while the mail server has it: UNKNOWN is saved without waiting for the answer", async () => {
    seed(TWO);
    h.smtp.mockImplementation(() => {
      queueMicrotask(() => h.shutdown.giveUp.abort());
      return new Promise(() => undefined);
    });
    await tick();
    expect(state()).toEqual(["UNKNOWN", 0]);
    expect(attempts()).toEqual([["automation:run:0", "UNKNOWN"]]);
    expect(units()).toBe(1);
    expect(logs()).toEqual(["UNKNOWN"]);
  });

  it("stopping before the run is taken: left alone", async () => {
    seed();
    h.shutdown.stopping.abort();
    await tick();
    expect(next().tries).toBe(0);
    expect(requests()).toBe(0);
  });

  it("stopping while the mail server is checked: nothing claimed", async () => {
    seed();
    h.verify.mockImplementation(async () => {
      h.shutdown.stopping.abort();
      return true;
    });
    await tick();
    expect(state()).toEqual(["RUNNING", 0]);
    expect([requests(), units(), attempts().length, logs().length]).toEqual([0, 0, 0, 0]);
  });
});

describe("changed while the mail server is checked, before the claim", () => {
  const meanwhile = (change: () => unknown) =>
    h.verify.mockImplementation(async () => {
      await change();
      return true;
    });

  it.each([["status", { status: "PAUSED" }], ["step", { currentStep: 1 }]])(
    "the run's %s: no claim, unit or email",
    async (_name, data) => {
      seed(TWO);
      meanwhile(() => prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data }));
      await tick();
      expect([requests(), units(), attempts().length, logs().length]).toEqual([0, 0, 0, 0]);
    },
  );

  it.each([
    ["ACCEPTED", ["COMPLETED", 1]],
    ["CLAIMED", ["RUNNING", 0]],
    ["UNKNOWN", ["UNKNOWN", 0]],
  ])("another job's claim, %s: not sent again", async (other, expected) => {
    seed();
    meanwhile(() => claim(other));
    await tick();
    expect(state()).toEqual(expected);
    expect(requests()).toBe(0);
    expect(units()).toBe(0);
  });
});

describe("tries", () => {
  it.each([
    ["suppression list", () => db.failOnce("emailSuppression", "findMany")],
    ["subscription", () => db.failOnce("subscription", "findUnique")],
    ["usage counter", () => db.failOnce("usageRecord", "findUnique")],
    ["template", () => db.failOnce("emailTemplate", "findFirst")],
    ["claim lookup", () => db.failOnce("contactAttempt", "findFirst")],
    ["mail server", () => void h.verify.mockRejectedValueOnce(new Error("down"))],
  ])("a failed %s check: nothing claimed, and once due again it sends once", async (_name, fail) => {
    seed();
    fail();
    await tick();
    expect(state()).toEqual(["RUNNING", 0]);
    expect(next().tries).toBe(1);
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
    expect(logs()).toEqual([]);
    // Not due: nothing happens before that.
    await tick();
    expect(requests()).toBe(0);

    await again();
    expect(state()).toEqual(["COMPLETED", 1]);
    expect(requests()).toBe(1);
    expect(units()).toBe(1);
  });

  it.each([
    ["emailAutomationRun", "findUnique"],
    ["organization", "findMany"],
  ])("a failed %s.%s before the take counts no try", async (model, op) => {
    seed();
    db.failOnce(model, op);
    await expect(tick()).rejects.toThrow("database unavailable");
    expect(next().tries).toBe(0);
  });

  it("back off 2, 4, 8, 16, 32 and then 60 minutes; FAILED after the 12th, with one report", async () => {
    seed();
    h.verify.mockRejectedValue(new Error(`down ${TO}`));
    const waits: number[] = [];
    await tick();
    while (run().status === "RUNNING") {
      waits.push(Math.round((next().at - Date.now()) / MINUTE));
      await again();
    }
    await again();

    expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60, 60, 60]);
    expect(state()).toEqual(["FAILED", 0]);
    expect(h.verify).toHaveBeenCalledTimes(12);
    expect(h.reportError).toHaveBeenCalledTimes(1);
    expect(String(h.reportError.mock.calls[0][2])).toContain("run");
    expect(String(h.reportError.mock.calls[0][2])).not.toContain("Prospect");
    expect(JSON.stringify(printed)).not.toContain("Prospect");
  });

  it("a check that recovers on the 12th try sends once", async () => {
    seed([SEND], { context: { _next: { at: 0, tries: 11 } } });
    await tick();
    expect(state()).toEqual(["COMPLETED", 1]);
    expect(h.reportError).not.toHaveBeenCalled();
  });

  it("killed on every one of 12 tries: FAILED without another", async () => {
    seed([SEND], { context: { _next: { at: 0, tries: 12 } } });
    await tick();
    await tick();
    expect(state()).toEqual(["FAILED", 0]);
    expect(requests()).toBe(0);
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });

  it("killed on the 12th after the claim: UNKNOWN, not FAILED", async () => {
    seed([SEND], { context: { _next: { at: 0, tries: 12 } } });
    claim("UNKNOWN");
    await tick();
    expect(state()).toEqual(["UNKNOWN", 0]);
  });
});

describe("recorded and passed, as before", () => {
  it.each([["a"], [null]])("opted out (%s)", async (org) => {
    seed(TWO);
    db.seed("emailSuppression", { id: "s", email: TO.toLowerCase(), organizationId: org, reason: "UNSUBSCRIBED" });
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
    expect(logs()).toEqual(["SUPPRESSED"]);
    expect([requests(), units(), attempts().length]).toEqual([0, 0, 0]);
  });

  it("over the email allowance", async () => {
    seed([SEND], { maxEmails: 0 });
    await tick();
    expect(state()).toEqual(["COMPLETED", 1]);
    expect(logs()).toEqual(["QUOTA_EXCEEDED"]);
    expect([requests(), units(), attempts().length]).toEqual([0, 0, 0]);
  });

  it("blocked between the check and the claim: paused, nothing kept", async () => {
    seed();
    db.after("organization", "findMany", () =>
      void prisma.organization.update({ where: { id: "a" }, data: { status: "SUSPENDED" } }),
    );
    await tick();
    expect(state()).toEqual(["PAUSED", 0]);
    expect([requests(), units(), attempts().length, logs().length]).toEqual([0, 0, 0, 0]);
  });
});

describe("waits and branches", () => {
  it("a wait stores its date with the next step, and nothing goes out before it", async () => {
    seed([{ kind: "WAIT", days: 3 }, SEND]);
    const before = Date.now();
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
    expect(next().tries).toBe(0);
    expect(next().at).toBeGreaterThanOrEqual(before + 3 * DAY);
    await tick();
    expect(requests()).toBe(0);
    await again();
    expect(state()).toEqual(["COMPLETED", 2]);
    expect(requests()).toBe(1);
  });

  const branch = (ifTrue: number, ifFalse: number, field = "plan") => ({
    kind: "BRANCH", condition: { field, op: "=", value: "pro" }, ifTrue, ifFalse,
  });

  it.each([["pro", 2], ["free", 1]])("plan %s goes to step %i", async (plan, step) => {
    seed([branch(2, 1), SEND, SEND], { context: { plan } });
    await tick();
    expect(state()).toEqual(["RUNNING", step]);
  });

  it("an internal key can't be a branch's field", async () => {
    seed([branch(2, 1, "_next"), SEND, SEND], { context: { _next: { at: 0, tries: 0 } } });
    await tick();
    expect(state()).toEqual(["RUNNING", 1]);
  });

  it.each([[branch(0, 1)], [branch(1, 0)], [branch(1, 9)]])("a stored branch that doesn't go forward: FAILED with an alert", async (bad) => {
    seed([bad, SEND]);
    await tick();
    expect(state()).toEqual(["FAILED", 0]);
    expect(h.reportError).toHaveBeenCalledTimes(1);
  });

  it("the validator takes only later steps", () => {
    const check = (...steps: unknown[]) => validateAutomationSequence(steps);
    expect(check(branch(1, 2, "tag"), SEND, SEND)).toBeNull();
    expect(check(SEND, branch(0, 2, "tag"), SEND)).toMatch(/^Step 2: choose a later step/);
    expect(check(branch(1, 2), SEND, SEND)).toMatch(/^Step 1: a condition can only use/);
    expect(check({ ...branch(1, 2, "tag"), condition: { field: "tag", op: "=", value: " " } }, SEND, SEND)).toMatch(/^Step 1: the condition needs a value/);
    expect(check(branch(1, 0, "tag"), SEND)).toMatch(/^Step 1: choose a later step/);
    expect(check(SEND, branch(2, 1, "tag"), SEND)).toMatch(/^Step 2: choose a later step/);
  });

  it.each([["pro", 2], ["PRO ", 2], ["free", 1]])("the contact's tag %j goes to step %i (CAL-200)", async (tag, step) => {
    seed([branch(2, 1, "tag"), SEND, SEND]);
    db.seed("contact", { id: "tagged", organizationId: db.row("emailAutomationRun", "run")!.organizationId, businessName: "Shop", tags: [tag] });
    await prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { contactId: "tagged" } });
    await tick();
    expect(state()).toEqual(["RUNNING", step]);
  });
});

describe("another organisation", () => {
  it("its contact stops the run", async () => {
    seed();
    db.seed("contact", { id: "c-b", organizationId: "b", businessName: "Secret Co" });
    await prisma.emailAutomationRun.updateMany({ where: { id: "run" }, data: { contactId: "c-b" } });
    await tick();
    expect(state()).toEqual(["CANCELED", 0]);
    expect(requests()).toBe(0);
  });

  it("its template and opt-out have no effect", async () => {
    seed(TWO, {});
    seedOrg("b");
    db.seed("emailTemplate", { id: "tpl-b", organizationId: "b", deletedAt: null, subject: "B", htmlBody: "B" });
    db.seed("emailSuppression", { id: "s", email: TO.toLowerCase(), organizationId: "b", reason: "UNSUBSCRIBED" });
    await prisma.emailTemplate.updateMany({ where: { id: "tpl" }, data: { htmlBody: "[{{company}}]" } });

    await tick();
    expect((h.smtp.mock.calls[0][0] as { html: string }).html).toMatch(/^\[\]\n/);

    await prisma.emailAutomation.updateMany({ where: { id: "au" }, data: { sequence: [SEND, { kind: "SEND_EMAIL", templateId: "tpl-b" }] } });
    await tick();
    expect(requests()).toBe(1);
  });
});

describe("a trigger", () => {
  it("creates a run that is due now, can't set internal keys, and queues nothing", async () => {
    for (const org of ["a", "b"]) {
      db.seed("emailAutomation", { id: `au-${org}`, organizationId: org, trigger: "DEAL_WON", active: true, deletedAt: null });
    }
    const before = Date.now();
    const lock = vi.fn((_sql: string, values: unknown[]) => [{ id: values[0] }]);
    db.onRaw(lock);
    await enqueueAutomationRun("a", "DEAL_WON", {
      email: TO,
      data: { _next: { at: 0, tries: -99 }, _x: 1, city: "Kandy" },
    });

    const [created, ...others] = db.rows("emailAutomationRun");
    expect(others).toEqual([]);
    expect(created).toMatchObject({ organizationId: "a", automationId: "au-a", status: "RUNNING" });
    expect(Object.keys(created.context).sort()).toEqual(["_next", "city", "contactId", "email"]);
    expect(created.context._next.tries).toBe(0);
    expect(created.context._next.at).toBeGreaterThanOrEqual(before);
    expect(h.queueAdd).not.toHaveBeenCalled();
    expect(lock.mock.calls[0][0]).toContain("FOR SHARE");
    expect(lock.mock.calls[0][1]).toEqual(["au-a", "a"]);
  });
});

describe("the timer", () => {
  // Which runs are due, and in what order, is the database's: see tests/integration.
  it("queues what the query returns, under an id BullMQ takes, with the turn as priority", async () => {
    const asked = vi.fn((sql: string, _values: unknown[]) =>
      sql.includes("row_number()") ? [{ id: "due", currentStep: 2, turn: 3 }] : [],
    );
    db.onRaw(asked);
    await emailSweep();

    const options = { jobId: "tick-due-2", priority: 3, attempts: 1, removeOnComplete: true, removeOnFail: true };
    expect(h.queueAdd.mock.calls).toEqual([["tick", { runId: "due" }, options]]);
    const { acceptedByBullMQ } = await vi.importActual<{ acceptedByBullMQ(o: object): boolean }>(
      "../../../../tests/_helpers/bullmq-accepts",
    );
    expect(acceptedByBullMQ(options)).toBe(true);
    expect(h.reportError).not.toHaveBeenCalled();
  });
});

describe("GET /automations", () => {
  it("leaves out deleted ones (CAL-105)", async () => {
    db.reset();
    db.onRaw(() => []);
    for (const id of ["live", "gone"]) {
      db.seed("emailAutomation", { id, organizationId: "a", createdAt: new Date(), deletedAt: id === "gone" ? new Date() : null });
    }
    const res = await fetch(`${base}/automations`, { headers: { "x-org": "a" } });
    const { items } = (await res.json()) as { items: Row[] };
    expect(items.map((a) => a.id)).toEqual(["live"]);
  });

  it("adds the unknown and failed runs, asked once, for the caller's organisation only", async () => {
    db.seed("emailAutomation", { id: "au", organizationId: "a" }, { id: "quiet", organizationId: "a" }, { id: "au-b", organizationId: "b" });
    const asked = vi.fn((_sql: string, _values: unknown[]) => [
      { automationId: "au", status: "UNKNOWN", email: "new@x.test", total: 25 },
      { automationId: "au", status: "FAILED", email: "f@x.test", total: 3 },
      { automationId: "au", status: "UNKNOWN", email: "old@x.test", total: 25 },
      { automationId: "au", status: "UNKNOWN", email: "new@x.test", total: 25 },
      { automationId: "au", status: "UNKNOWN", email: null, total: 25 },
    ]);
    db.onRaw(asked);

    const res = await fetch(`${base}/automations`, { headers: { "x-org": "a" } });
    const { items } = (await res.json()) as { items: Row[] };

    const counts = Object.fromEntries(items.map((i) => [i.id, [i.unknownCount, i.unknownPeople, i.failedCount]]));
    expect(counts).toEqual({ au: [25, ["new@x.test", "old@x.test"], 3], quiet: [0, [], 0] });
    expect(asked).toHaveBeenCalledTimes(2);
    expect(asked.mock.calls[0][0]).toContain('WHERE "organizationId" = ?');
    expect(asked.mock.calls[0][1]).toEqual(["a", 20]);
    expect(asked.mock.calls[1][0]).toContain('WHERE "organizationId" = ?');
    expect(asked.mock.calls[1][1]).toEqual(["a"]);
  });
});

describe("PATCH /automations/:id", () => {
  async function patch(org: string, body: Row) {
    const app = express().use(express.json()).use(marketingRouter);
    const server = await new Promise<Server>((done) => {
      const s: Server = app.listen(0, "127.0.0.1", () => done(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/automations/au`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-org": org },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Row };
    } finally {
      server.close();
    }
  }
  const steps = () => (db.row("emailAutomation", "au")!.sequence as Row[]).length;

  it("refuses other steps while someone is partway through, but not another name", async () => {
    seed(TWO);
    expect(await patch("a", { sequence: [{ kind: "WAIT", days: 1 }, ...TWO] })).toMatchObject({
      status: 409,
      body: { error: "automation_in_use", explanation: expect.any(String) },
    });
    expect(steps()).toBe(2);
    expect((await patch("a", { name: "renamed" })).status).toBe(200);
  });

  it("takes other steps once every run has ended", async () => {
    seed(TWO);
    await (prisma as any).emailAutomationRun.updateMany({ where: { id: "run" }, data: { status: "COMPLETED" } });
    expect((await patch("a", { sequence: [SEND] })).status).toBe(200);
    expect(steps()).toBe(1);
  });
});
