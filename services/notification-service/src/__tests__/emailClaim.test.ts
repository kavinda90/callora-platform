/**
 * CAL-169 — one claim per person and step: cold and outreach email with the real
 * workers, claims and quota on a fake database. Resend, billing and the queue
 * are fakes. Real concurrency is checked on Postgres.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { prisma } from "@callora/shared";
import { claimEmails, coldStepKey, outreachStepKey, settleEmail } from "../lib/emailClaim.js";
import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { dispatchAdhocColdSend } from "../workers/coldSendAdhoc.js";
import { outreachTick } from "../workers/outreachOrchestratorWorker.js";
import { emailSweep, startEmailSweep } from "../workers/emailSweep.js";
import router from "../routes/coldEmailSequences.js";
import { replyJudged, waitForReply } from "../lib/unreadReply.js";
import { clearResendPause, noteResendFailure, resendPaused, RESEND_PAUSE_MS } from "../lib/resendPause.js";

const h = vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET = "test-nextauth-secret-0123456789abcdef";
  return {
    resend: vi.fn(),
    cap: vi.fn(),
    report: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    senderUse: vi.fn(async () => undefined),
    opener: vi.fn(),
    lint: vi.fn(),
    domainOf: null as string | null,
    reportError: vi.fn(),
  };
});

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
  reportError: h.reportError,
}));
vi.mock("../lib/resendClient.js", () => ({
  sendResendEmail: h.resend,
  ResendError: class extends Error {
    static [Symbol.hasInstance](err: unknown) {
      return (err as Error | null)?.name === "ResendError";
    }
  },
}));
vi.mock("../lib/senderPool.js", () => ({
  allocateSender: async () => ({ sender: { id: "snd", fromEmail: "hi@pool.test", replyToEmail: null }, domain: { organizationId: h.domainOf } }),
  recordSenderUse: h.senderUse,
}));
vi.mock("../lib/coldEmailBilling.js", () => ({
  assertColdEmailSpendCap: h.cap,
  releaseColdEmailSpend: h.release,
  reportColdEmailSend: h.report,
}));
vi.mock("../lib/coldEmailAi.js", () => ({ generateOpener: h.opener }));
vi.mock("../lib/spamLinter.js", () => ({ lintColdEmail: h.lint }));
vi.mock("../lib/queue.js", () => ({ coldSendQueue: {} }));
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
  snapshot(): Record<string, Row[]>;
  failOnce(model: string, op: string, error?: Error): void;
  after(model: string, op: string, fn: () => void): void;
  onRaw(fn: (sql: string) => unknown): void;
};

const EMAIL = "Jane@Prospect.test";
const LOWER = "jane@prospect.test";
const DAY = 86_400_000;
const WINDOW = { sendingDays: [1, 2, 3, 4, 5, 6, 7], sendingStartHour: 0, sendingEndHour: 24, defaultTimezone: "UTC" };

function seedOrg(org: string, limit: number | null = null) {
  db.seed("plan", { id: `plan-${org}`, maxEmailsPerMonth: limit });
  db.seed("organization", { id: org, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: `sub-${org}`, organizationId: org, planId: `plan-${org}` });
}
function seedCold() {
  db.seed("coldSequence", { id: "seq", organizationId: "a", status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("coldSequenceStep", { id: "s0", sequenceId: "seq", order: 0, waitDays: 0, subjectTemplate: "Hi", bodyTemplate: "<p>Hi</p>", textBodyTemplate: null, useAiOpener: false, threadWithPrev: true });
  db.seed("coldSequenceStep", { id: "s1", sequenceId: "seq", order: 1, waitDays: 3, subjectTemplate: "Again", bodyTemplate: "<p>Again</p>", textBodyTemplate: null, useAiOpener: false, threadWithPrev: true });
  db.seed("coldRecipient", { id: "r", sequenceId: "seq", organizationId: "a", email: EMAIL, status: "ACTIVE", currentStep: 0, nextSendAt: new Date(0), assignedSenderId: null, vars: {}, createdAt: new Date() });
}
function seedOutreach(recipientIds = ["o1"]) {
  db.seed("outreachSequence", { id: "out", organizationId: "a", status: "RUNNING", deletedAt: null, personaFromName: "Ann", totalSent: 0, ...WINDOW });
  db.seed("outreachStep", { id: "os0", sequenceId: "out", order: 0, kind: "EMAIL", waitDays: 0, subjectTemplate: "Hi", bodyTemplate: "<p>Hi</p>", textBodyTemplate: null, useAiOpener: false, sequenceId_order: { sequenceId: "out", order: 0 } });
  db.seed("outreachStep", { id: "os1", sequenceId: "out", order: 1, kind: "WAIT", waitDays: 2 });
  for (const id of recipientIds) {
    db.seed("outreachRecipient", { id, sequenceId: "out", organizationId: "a", email: EMAIL, status: "ACTIVE", currentStep: 0, nextActionAt: new Date(0), vars: {} });
  }
}

const job = (over: Row = {}) =>
  coldSendDispatch({ data: { recipientId: "r", sequenceId: "seq", organizationId: "a", stepId: "s0", ...over } } as never);
const adhoc = () =>
  dispatchAdhocColdSend({
    organizationId: "a",
    recipientEmail: EMAIL,
    vars: {},
    subjectTemplate: "Hi",
    bodyTemplate: "<p>Hi</p>",
    textBodyTemplate: null,
    useAiOpener: false,
    outreachRecipientId: "o1",
    outreachSequenceId: "out",
    stepOrder: 0,
  });
const tick = () => outreachTick({} as never);

const recipient = () => db.row("coldRecipient", "r")!;
const out = (id = "o1") => db.row("outreachRecipient", id)!;
const attempts = () => db.rows("contactAttempt");
const sends = () => db.rows("coldSend");
const units = () => db.rows("usageRecord").reduce((n, r) => n + r.emailsSent, 0);
const inMinutes = (date: Date) => Math.round((date.getTime() - Date.now()) / 60_000);

const resendError = (status: number) => Object.assign(new Error(`private text about ${EMAIL}`), { name: "ResendError", status });

/** What the timer's two updates do. The SQL itself runs in tests/integration/repeat-emails.check.mjs. */
async function markUnknown(sql: string): Promise<number> {
  const table = /UPDATE "(ColdSend|EmailSend)"/.exec(sql)?.[1];
  if (!table) return 0;
  const args = {
    where: {
      status: "QUEUED" as const,
      OR: attempts()
        .filter((a) => a.state === "UNKNOWN")
        .map((a) => ({ id: a.recipientId, organizationId: a.organizationId })),
    },
    data: { status: "UNKNOWN" as const },
  };
  const { count } = table === "ColdSend" ? await prisma.coldSend.updateMany(args) : await prisma.emailSend.updateMany(args);
  return count;
}

beforeEach(() => {
  vi.stubEnv("COLD_EMAIL_SENDING_ENABLED", "true");
  db.reset();
  clearResendPause();
  vi.clearAllMocks();
  let n = 0;
  h.resend.mockImplementation(async () => ({ id: `re-${++n}` }));
  h.cap.mockResolvedValue({ ok: true });
  h.opener.mockResolvedValue("Nice shop.");
  h.lint.mockReturnValue({ shouldBlock: false, score: 0, issues: [] });
  h.domainOf = null;
  db.onRaw(markUnknown);
  seedOrg("a");
});
afterEach(() => vi.unstubAllEnvs());

describe("cold email", () => {
  beforeEach(() => seedCold());

  it("claim, unit and row before the request; sent moves the recipient on", async () => {
    h.resend.mockImplementation(async () => {
      expect(attempts()).toEqual([expect.objectContaining({ state: "CLAIMED", stepKey: coldStepKey("r", 0), units: 1 })]);
      expect(sends()).toEqual([expect.objectContaining({ status: "QUEUED", id: attempts()[0].recipientId })]);
      expect(units()).toBe(1);
      return { id: "re-9" };
    });
    await job();

    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(attempts()[0]).toMatchObject({ state: "ACCEPTED", vendorId: "re-9", destination: LOWER, channel: "EMAIL" });
    expect(sends()[0]).toMatchObject({ status: "SENT", providerMessageId: "re-9", organizationId: "a" });
    expect(db.row("coldSequence", "seq")!.totalSent).toBe(1);
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 1, threadId: "re-9", assignedSenderId: "snd" });
    expect(recipient().nextSendAt.getTime()).toBeGreaterThan(Date.now() + 2 * DAY);
    expect(h.senderUse).toHaveBeenCalledWith("snd");
    expect(h.report).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 500", resendError(500)],
    ["a cut connection", new TypeError("fetch failed")],
  ])("%s: held, unit kept, never sent again, no later step", async (_label, error) => {
    h.resend.mockRejectedValueOnce(error);
    await job();
    // At once, not only when another job looks.
    expect(recipient()).toMatchObject({ currentStep: 0, nextSendAt: null });
    await job();
    // An out-of-office reply makes the recipient due again.
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { nextSendAt: new Date(0) } });
    await job();
    await job({ stepId: "s1" });

    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(attempts()).toEqual([expect.objectContaining({ state: "UNKNOWN", units: 1 })]);
    expect(units()).toBe(1);
    expect(sends()).toEqual([expect.objectContaining({ status: "UNKNOWN" })]);
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 0, nextSendAt: null });
    expect(h.cap).toHaveBeenCalledTimes(1);
    expect(h.senderUse).toHaveBeenCalledTimes(1);
    expect(h.report).not.toHaveBeenCalled();
  });

  it("refused for good: FAILED, unit back, held, not asked again", async () => {
    h.resend.mockRejectedValueOnce(resendError(422));
    await job();
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { nextSendAt: new Date(0) } });
    await job();

    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(units()).toBe(0);
    expect(attempts()[0]).toMatchObject({ state: "RELEASED", units: 0 });
    expect(sends()).toEqual([expect.objectContaining({ status: "FAILED", errorMessage: "resend_422" })]);
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 0, nextSendAt: null });
    expect(h.senderUse).not.toHaveBeenCalled();
  });

  it("try later: no row, no unit, again in 30 minutes, then sent once", async () => {
    h.resend.mockRejectedValueOnce(resendError(429));
    await job();

    expect(sends()).toEqual([]);
    expect(units()).toBe(0);
    expect(attempts()[0]).toMatchObject({ state: "RELEASED", units: 0 });
    expect(inMinutes(recipient().nextSendAt)).toBe(30);
    expect(h.reportError).toHaveBeenCalledTimes(1);
    expect(h.senderUse).not.toHaveBeenCalled();

    await job();
    expect(h.resend).toHaveBeenCalledTimes(2);
    expect(units()).toBe(1);
    expect(sends()).toEqual([expect.objectContaining({ status: "SENT" })]);
    expect(attempts()).toEqual([expect.objectContaining({ state: "ACCEPTED" })]);
    expect(recipient().currentStep).toBe(1);
  });

  it("the spend cap is reached: paused, with the reason (CAL-227)", async () => {
    h.cap.mockResolvedValueOnce({ ok: false, scope: "daily" });
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(db.rows("coldSequence").map((r) => r.status)).toEqual(["PAUSED"]);
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_SPEND_CAP" })]);
  });

  it("the spend cap can't be checked: nothing sent, again in 30 minutes (CAL-180)", async () => {
    h.cap.mockRejectedValueOnce(new Error("billing is down"));
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect([attempts(), sends(), units()]).toEqual([[], [], 0]);
    expect(inMinutes(recipient().nextSendAt)).toBe(30);
    await job();
    expect(h.resend).toHaveBeenCalledTimes(1);
  });

  it("two jobs at once give one email", async () => {
    await Promise.all([job(), job()]);
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(attempts()).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    expect(units()).toBe(1);
  });

  it("another job claimed between the look and the claim: nothing of ours stays", async () => {
    db.after("coldSend", "findFirst", () =>
      db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: coldStepKey("r", 0), state: "CLAIMED", recipientId: null }),
    );
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(sends()).toEqual([]);
    expect(units()).toBe(0);
    expect(inMinutes(recipient().nextSendAt)).toBe(5);
  });

  it("a claim another job holds: looked at again in 5 minutes, nothing reserved", async () => {
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: coldStepKey("r", 0), state: "CLAIMED" });
    await job();
    expect(inMinutes(recipient().nextSendAt)).toBe(5);
    expect(h.cap).not.toHaveBeenCalled();
    expect(h.resend).not.toHaveBeenCalled();
  });

  it("already accepted: moves on without sending", async () => {
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: coldStepKey("r", 0), state: "ACCEPTED", recipientId: "old" });
    db.seed("coldSend", { id: "old", organizationId: "a", recipientId: "r", stepId: "s0", status: "SENT", senderId: "snd", providerMessageId: "re-old" });
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(recipient()).toMatchObject({ currentStep: 1, threadId: "re-old" });
    expect(db.row("coldSequence", "seq")!.totalSent).toBe(0);
  });

  it.each(["QUEUED", "FAILED", "SENT", "DELIVERED", "UNKNOWN"])("a %s row from before claims: held", async (status) => {
    db.seed("coldSend", { id: "old", organizationId: "a", recipientId: "r", stepId: "s0", status });
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(recipient()).toMatchObject({ status: "ACTIVE", nextSendAt: null });
    expect(sends()[0].status).toBe(status === "QUEUED" ? "UNKNOWN" : status);
  });

  it("a reply during the send stays; the send is still recorded", async () => {
    h.resend.mockImplementation(async () => {
      await prisma.coldRecipient.update({ where: { id: "r" }, data: { status: "REPLIED", nextSendAt: null } });
      return { id: "re-1" };
    });
    await job();
    expect(recipient()).toMatchObject({ status: "REPLIED", currentStep: 0 });
    expect(sends()[0].status).toBe("SENT");
  });

  it("an opt-out saved after the first check: no claim, no unit, unsubscribed", async () => {
    db.after("coldSend", "findFirst", () =>
      db.seed("emailSuppression", { id: "o", organizationId: null, email: LOWER, reason: "UNSUBSCRIBED" }),
    );
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
    expect(recipient().status).toBe("UNSUBSCRIBED");
  });

  it("opt-outs can't be read in the claim: nothing is sent or kept", async () => {
    db.after("coldSend", "findFirst", () => db.failOnce("emailSuppression", "findMany"));
    await expect(job()).rejects.toThrow("database unavailable");
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
  });

  it("quota used up: no claim, no unit, no request; the sequence is paused", async () => {
    db.reset();
    seedOrg("a", 0);
    seedCold();
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
    expect(sends()).toEqual([expect.objectContaining({ status: "SKIPPED", skipReason: "quota_exceeded" })]);
    expect(db.row("coldSequence", "seq")!.status).toBe("PAUSED");
  });

  it("quota used up: no tokens for an opener either, and it charges nothing when there is room", async () => {
    db.reset();
    seedOrg("a", 0);
    seedCold();
    await prisma.coldSequenceStep.update({ where: { id: "s0" }, data: { useAiOpener: true } });
    await job();
    expect(h.opener).not.toHaveBeenCalled();
    await prisma.plan.update({ where: { id: "plan-a" }, data: { maxEmailsPerMonth: 1 } });
    await prisma.coldSequence.update({ where: { id: "seq" }, data: { status: "RUNNING" } });
    await job();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(units()).toBe(1);
    expect(recipient().vars).toEqual({ aiOpener: "Nice shop." });
  });

  it.each([
    ["replied", () => prisma.coldRecipient.update({ where: { id: "r" }, data: { status: "REPLIED" } })],
    ["moved to another step", () => prisma.coldRecipient.update({ where: { id: "r" }, data: { currentStep: 1 } })],
    ["sequence paused", () => prisma.coldSequence.update({ where: { id: "seq" }, data: { status: "PAUSED" } })],
    ["sequence deleted", () => prisma.coldSequence.update({ where: { id: "seq" }, data: { deletedAt: new Date() } })],
  ])("%s between the checks and the claim: nothing sent or kept", async (_what, change) => {
    h.cap.mockImplementationOnce(async () => (await change(), { ok: true }));
    await job();
    expect(h.cap).toHaveBeenCalledTimes(1);
    expect(h.resend).not.toHaveBeenCalled();
    expect([attempts(), sends(), units()]).toEqual([[], [], 0]);
  });

  it("quota used up: the spend cap isn't reserved", async () => {
    db.reset();
    seedOrg("a", 0);
    seedCold();
    await job();
    expect(h.cap).not.toHaveBeenCalled();
  });

  it("an empty opener is kept, so another try doesn't pay again", async () => {
    await prisma.coldSequenceStep.update({ where: { id: "s0" }, data: { useAiOpener: true } });
    h.opener.mockResolvedValue("");
    h.resend.mockRejectedValueOnce(resendError(429));
    await job();
    await job();
    expect(h.resend).toHaveBeenCalledTimes(2);
    expect(h.opener).toHaveBeenCalledTimes(1);
  });

  it("the job fails before the claim: again in 30 minutes, not every minute", async () => {
    await prisma.coldSequenceStep.update({ where: { id: "s0" }, data: { useAiOpener: true } });
    db.failOnce("coldRecipient", "updateMany");
    await expect(job()).rejects.toThrow();
    expect(h.resend).not.toHaveBeenCalled();
    expect(inMinutes(recipient().nextSendAt)).toBe(30);
  });

  it.each([
    ["sent", undefined, { currentStep: 1 }],
    ["unknown", 500, { currentStep: 0, nextSendAt: null }],
  ])("the job fails after a result (%s): the recipient keeps what it gave them", async (_what, status, expected) => {
    if (status) h.resend.mockRejectedValueOnce(resendError(status));
    h.senderUse.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(job()).rejects.toThrow();
    expect(recipient()).toMatchObject(expected);
    if (!status) expect(inMinutes(recipient().nextSendAt)).toBe((3 * DAY) / 60_000);
  });

  it("spam lint: the claim and the unit are given back", async () => {
    h.lint.mockReturnValue({ shouldBlock: true, score: 90, issues: [{ code: "x" }] });
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()[0]).toMatchObject({ state: "RELEASED", units: 0 });
    expect(units()).toBe(0);
    expect(sends()[0]).toMatchObject({ status: "SKIPPED", skipReason: "spam_lint:90:x" });
    expect(db.row("coldSequence", "seq")!.status).toBe("PAUSED");
  });

  it("spam lint blocks only because of this person's data: only they are stopped", async () => {
    h.lint.mockReturnValueOnce({ shouldBlock: true, score: 90, issues: [{ code: "x" }] });
    await job();
    expect(h.resend).not.toHaveBeenCalled();
    expect(units()).toBe(0);
    expect(recipient()).toMatchObject({ status: "SKIPPED", nextSendAt: null });
    expect(db.row("coldSequence", "seq")!.status).toBe("RUNNING");
  });

  it("no opener because Gemini couldn't be asked: asked again next time", async () => {
    await prisma.coldSequenceStep.update({ where: { id: "s0" }, data: { useAiOpener: true } });
    h.opener.mockResolvedValueOnce(null);
    h.resend.mockRejectedValueOnce(resendError(429));
    await job();
    await job();
    expect(h.opener).toHaveBeenCalledTimes(2);
    expect(recipient().vars).toEqual({ aiOpener: "Nice shop." });
  });

  it("the result is saved on the third try", async () => {
    db.failOnce("coldSend", "updateMany");
    db.failOnce("coldSend", "updateMany");
    await job();
    expect(attempts()[0].state).toBe("ACCEPTED");
    expect(db.row("coldSequence", "seq")!.totalSent).toBe(1);
  });

  it("the result can't be saved: the claim expires to unknown, and it is never sent again", async () => {
    for (let i = 0; i < 3; i++) db.failOnce("coldSend", "updateMany");
    await expect(job()).rejects.toThrow("database unavailable");
    expect(attempts()[0].state).toBe("CLAIMED");
    expect(sends()[0].status).toBe("QUEUED");

    await prisma.contactAttempt.updateMany({ data: { claimedAt: new Date(Date.now() - 121_000) } });
    await emailSweep();
    expect(attempts()[0].state).toBe("UNKNOWN");
    expect(sends()[0].status).toBe("UNKNOWN");

    await job();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(units()).toBe(1);
    expect(recipient()).toMatchObject({ currentStep: 0, nextSendAt: null });
  });

  it("a job that names another organisation changes nothing", async () => {
    seedOrg("b");
    const before = db.snapshot();
    await job({ organizationId: "b" });
    expect(db.snapshot()).toEqual(before);
    expect(h.resend).not.toHaveBeenCalled();
  });

  it("a job that names another sequence's step sends nothing", async () => {
    db.seed("coldSequenceStep", { id: "other", sequenceId: "elsewhere", order: 0 });
    await job({ stepId: "other" });
    expect(h.resend).not.toHaveBeenCalled();
  });

  it("no address, step key or vendor text reaches the log", async () => {
    const logger = (await import("@callora/shared")).logger;
    const spies = (["info", "warn", "error"] as const).map((m) => vi.spyOn(logger, m));
    h.resend.mockRejectedValueOnce(resendError(500));
    await job();
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(logged).not.toMatch(/prospect|private text|cold:r/i);
    spies.forEach((s) => s.mockRestore());
  });

  it("the recipients list says when an unknown send was made", async () => {
    h.resend.mockRejectedValueOnce(resendError(500));
    await job();
    const app = express();
    app.use(router);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const get = async (org: string) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/seq/recipients`, { headers: { "x-org": org } });
      return { status: res.status, body: (await res.json()) as Row };
    };
    try {
      expect((await get("a")).body.items[0].unknownSendAt).toBe(sends()[0].createdAt.toISOString());
      expect((await get("b")).status).toBe(404);
      await prisma.coldSend.updateMany({ data: { status: "SENT" } });
      expect((await get("a")).body.items[0].unknownSendAt).toBeNull();
    } finally {
      server.close();
    }
  });
});

describe("outreach email", () => {
  beforeEach(() => seedOutreach());

  it("sent: advances, counted once", async () => {
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(attempts()[0]).toMatchObject({
      state: "ACCEPTED",
      stepKey: `outreach:out:0:${createHash("sha256").update(LOWER).digest("hex")}`,
      recipientId: sends()[0].id,
    });
    expect(out()).toMatchObject({ currentStep: 1, lastEmailSendId: sends()[0].id });
    expect(db.row("outreachSequence", "out")!.totalSent).toBe(1);
    expect(units()).toBe(1);
  });

  it("killed before the recipient moved on: advances without a second email", async () => {
    await adhoc();
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(out()).toMatchObject({ currentStep: 1, lastEmailSendId: sends()[0].id });
    expect(db.row("outreachSequence", "out")!.totalSent).toBe(1);
    expect(units()).toBe(1);
  });

  it("unknown: UNKNOWN, held, unit kept", async () => {
    h.resend.mockRejectedValueOnce(resendError(503));
    await tick();
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(out()).toMatchObject({ status: "UNKNOWN", currentStep: 0, nextActionAt: null });
    expect(sends()[0].status).toBe("UNKNOWN");
    expect(units()).toBe(1);
    expect(h.report).not.toHaveBeenCalled();
  });

  it("refused for good: STOPPED, unit back, and another row of the same address isn't asked again", async () => {
    h.resend.mockRejectedValueOnce(resendError(400));
    await tick();
    expect(out()).toMatchObject({ status: "STOPPED", nextActionAt: null });
    expect(sends()[0].status).toBe("FAILED");
    expect(units()).toBe(0);
    expect(await adhoc()).toMatchObject({ kind: "refused", retry: "never" });
    expect(h.resend).toHaveBeenCalledTimes(1);
  });

  it("try later: nothing stays, 30 minutes, then sent once", async () => {
    h.resend.mockRejectedValueOnce(resendError(401));
    await tick();
    expect(out()).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(inMinutes(out().nextActionAt)).toBe(30);
    expect(sends()).toEqual([]);
    expect(db.rows("coldSequenceStep")).toEqual([]);
    expect(units()).toBe(0);

    clearResendPause();
    await prisma.outreachRecipient.update({ where: { id: "o1" }, data: { nextActionAt: new Date(0) } });
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(2);
    expect(units()).toBe(1);
    expect(out().currentStep).toBe(1);
  });

  it("an unknown claim from before the recipient was marked: UNKNOWN, nothing sent", async () => {
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: outreachStepKey("out", 0, EMAIL), state: "UNKNOWN" });
    await tick();
    expect(out()).toMatchObject({ status: "UNKNOWN", currentStep: 0, nextActionAt: null });
    expect(h.resend).not.toHaveBeenCalled();
  });

  it("claimed by another: 5 minutes, nothing reserved", async () => {
    db.seed("contactAttempt", { id: "x", organizationId: "a", stepKey: outreachStepKey("out", 0, EMAIL), state: "CLAIMED" });
    await tick();
    expect(inMinutes(out().nextActionAt)).toBe(5);
    expect(h.cap).not.toHaveBeenCalled();
    expect(h.resend).not.toHaveBeenCalled();
  });

  const CHANGES: Array<[string, () => Promise<unknown>]> = [
    ["replied", () => prisma.outreachRecipient.updateMany({ data: { status: "REPLIED", nextActionAt: null } })],
    ["sequence paused", () => prisma.outreachSequence.update({ where: { id: "out" }, data: { status: "PAUSED" } })],
    ["sequence deleted", () => prisma.outreachSequence.update({ where: { id: "out" }, data: { deletedAt: new Date() } })],
  ];
  it.each(CHANGES)("%s between the checks and the claim: nothing sent or kept", async (_what, change) => {
    h.cap.mockImplementationOnce(async () => (await change(), { ok: true }));
    await tick();
    expect(h.cap).toHaveBeenCalledTimes(1);
    expect(h.resend).not.toHaveBeenCalled();
    expect([attempts(), sends(), units()]).toEqual([[], [], 0]);
  });

  it.each(CHANGES)("%s while the tick is sending to someone else: not looked at", async (_what, change) => {
    db.seed("outreachRecipient", { ...out(), id: "o2", email: "second@prospect.test" });
    h.resend.mockImplementationOnce(async () => (await change(), { id: "re-1" }));
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(h.cap).toHaveBeenCalledTimes(1);
  });

  it("the spend cap can't be checked: nothing sent, again in 30 minutes (CAL-180)", async () => {
    h.cap.mockRejectedValueOnce(new Error("billing is down"));
    await tick();
    expect(h.resend).not.toHaveBeenCalled();
    expect([attempts(), sends(), units()]).toEqual([[], [], 0]);
    expect(inMinutes(out().nextActionAt)).toBe(30);
  });

  it("the spend cap is reached: the sequence is paused, so it is asked once", async () => {
    h.cap.mockResolvedValueOnce({ ok: false, scope: "daily" });
    await tick();
    await tick();
    expect(h.cap).toHaveBeenCalledTimes(1);
    expect(h.resend).not.toHaveBeenCalled();
    expect(db.row("outreachSequence", "out")!.status).toBe("PAUSED");
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_SPEND_CAP" })]);
  });

  it("quota used up: the sequence is paused; no spend cap, no opener", async () => {
    db.reset();
    seedOrg("a", 0);
    seedOutreach();
    await prisma.outreachStep.update({ where: { id: "os0" }, data: { useAiOpener: true } });
    await tick();
    expect(h.cap).not.toHaveBeenCalled();
    expect(h.opener).not.toHaveBeenCalled();
    expect(db.row("outreachSequence", "out")!.status).toBe("PAUSED");
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ organizationId: "a", action: "WORK_PAUSED_EMAIL_QUOTA" })]);
    expect(out()).toMatchObject({ status: "ACTIVE", currentStep: 0 });
  });

  it("spam check: the sequence is paused, so it is tried once", async () => {
    h.lint.mockReturnValue({ shouldBlock: true, score: 90, issues: [{ code: "x" }] });
    await tick();
    await prisma.outreachRecipient.updateMany({ data: { nextActionAt: new Date(0) } });
    await tick();
    expect(h.resend).not.toHaveBeenCalled();
    expect(h.cap).toHaveBeenCalledTimes(1);
    expect(sends()).toHaveLength(1);
    expect(units()).toBe(0);
    expect(db.rows("auditLog")).toEqual([expect.objectContaining({ action: "WORK_PAUSED_SPAM_CHECK" })]);
  });

  it("an empty opener is kept, so another try doesn't pay again", async () => {
    await prisma.outreachStep.update({ where: { id: "os0" }, data: { useAiOpener: true } });
    h.opener.mockResolvedValue("");
    h.resend.mockRejectedValueOnce(resendError(429));
    await tick();
    await prisma.outreachRecipient.updateMany({ data: { nextActionAt: new Date(0) } });
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(2);
    expect(h.opener).toHaveBeenCalledTimes(1);
  });

  it("spam check blocks only because of one person's data: only they are stopped", async () => {
    db.seed("outreachRecipient", { ...out(), id: "o2", email: "second@prospect.test" });
    h.lint.mockReturnValueOnce({ shouldBlock: true, score: 90, issues: [{ code: "x" }] });
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(out()).toMatchObject({ status: "STOPPED", nextActionAt: null });
    expect(out("o2")).toMatchObject({ status: "ACTIVE", currentStep: 1 });
    expect(db.row("outreachSequence", "out")!.status).toBe("RUNNING");
    expect(units()).toBe(1);
  });

  it("no opener because Gemini couldn't be asked: asked again next time", async () => {
    await prisma.outreachStep.update({ where: { id: "os0" }, data: { useAiOpener: true } });
    h.opener.mockResolvedValueOnce(null);
    h.resend.mockRejectedValueOnce(resendError(429));
    await tick();
    await prisma.outreachRecipient.updateMany({ data: { nextActionAt: new Date(0) } });
    await tick();
    expect(h.opener).toHaveBeenCalledTimes(2);
    expect(out().vars).toEqual({ aiOpener: "Nice shop." });
  });

  it("the sending window closes during the tick: the next person waits until it opens", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-21T16:59:00Z") });
    try {
      await prisma.outreachSequence.update({ where: { id: "out" }, data: { sendingStartHour: 9, sendingEndHour: 17 } });
      db.seed("outreachRecipient", { ...out(), id: "o2", email: "second@prospect.test" });
      h.resend.mockImplementationOnce(async () => (vi.setSystemTime(new Date("2026-12-21T17:01:00Z")), { id: "re-1" }));
      await tick();
      expect(h.resend).toHaveBeenCalledTimes(1);
      expect(out("o2")).toMatchObject({ status: "ACTIVE", currentStep: 0 });
      expect(out("o2").nextActionAt.toISOString()).toMatch(/^2026-12-22T09:/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("two copies at once give one email", async () => {
    await Promise.all([adhoc(), adhoc()]);
    expect(h.resend).toHaveBeenCalledTimes(1);
    expect(units()).toBe(1);
  });

  const oldRow = (status: string) => {
    db.seed("coldSend", { id: "old", organizationId: "a", sequenceId: "osh_out", email: EMAIL, status });
  };

  it.each(["QUEUED", "FAILED", "SENT"])("a %s row from before claims: UNKNOWN, nothing sent", async (status) => {
    oldRow(status);
    await tick();
    expect(h.resend).not.toHaveBeenCalled();
    expect(attempts()).toEqual([]);
    expect(out().status).toBe("UNKNOWN");
    expect(sends()[0].status).toBe(status === "QUEUED" ? "UNKNOWN" : status);
  });

  it("a row of a step that has a claim doesn't hold the next step", async () => {
    oldRow("SENT");
    db.seed("contactAttempt", { id: "x", organizationId: "a", channel: "EMAIL", destination: LOWER, stepKey: outreachStepKey("out", 5, EMAIL), state: "ACCEPTED" });
    await tick();
    expect(h.resend).toHaveBeenCalledTimes(1);
  });

  it("another organisation's sequence is not used", async () => {
    await prisma.outreachSequence.update({ where: { id: "out" }, data: { organizationId: "b" } });
    expect(await adhoc()).toMatchObject({ kind: "refused" });
    expect(h.resend).not.toHaveBeenCalled();
  });
});

describe("claimEmails and settleEmail", () => {
  const items = [
    { stepKey: "k-b", to: "B@x.test", recipientId: "2" },
    { stepKey: "k-a", to: "a@x.test", recipientId: "1" },
    { stepKey: "k-c", to: "c@x.test", recipientId: "3" },
  ];
  const record = vi.fn(async () => undefined);

  it("drops opted-out people, claims in address order, charges the winners", async () => {
    db.seed("emailSuppression", { id: "o", organizationId: "a", email: "c@x.test", reason: "BOUNCED" });
    const claim = await claimEmails("a", items, record);
    expect(claim.won.map((w) => w.stepKey)).toEqual(["k-a", "k-b"]);
    expect(claim.suppressed).toEqual([expect.objectContaining({ stepKey: "k-c", reason: "BOUNCED" })]);
    expect(units()).toBe(2);

    const again = await claimEmails("a", items, record);
    expect(again.won).toEqual([]);
    expect(again.taken.map((t) => t.state)).toEqual(["CLAIMED", "CLAIMED"]);
    expect(units()).toBe(2);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("another organisation's opt-out doesn't count", async () => {
    db.seed("emailSuppression", { id: "o", organizationId: "b", email: "c@x.test", reason: "BOUNCED" });
    expect((await claimEmails("a", items, record)).won).toHaveLength(3);
  });

  it("over the limit: no claim, no unit, no row", async () => {
    db.reset();
    seedOrg("a", 2);
    await expect(claimEmails("a", items, record)).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
    expect(record).not.toHaveBeenCalled();
  });

  it.each([{ status: "SUSPENDED" as const }, { gdprDeletedAt: new Date() }])("blocked or closed (%j): nothing kept", async (org) => {
    await prisma.organization.update({ where: { id: "a" }, data: org });
    await expect(claimEmails("a", items, record)).rejects.toMatchObject({ name: "QuotaExceededError", blocked: true });
    expect(attempts()).toEqual([]);
  });

  it("the row can't be written: no claim and no unit", async () => {
    record.mockRejectedValueOnce(new Error("write failed"));
    await expect(claimEmails("a", items, record)).rejects.toThrow("write failed");
    expect(attempts()).toEqual([]);
    expect(units()).toBe(0);
  });

  it("settling twice moves nothing twice", async () => {
    const { won } = await claimEmails("a", [items[0]], record);
    const also = vi.fn(async () => undefined);
    await settleEmail(won[0].attemptId, { kind: "sent", vendorId: "v" }, also);
    await settleEmail(won[0].attemptId, { kind: "sent", vendorId: "v" }, also);
    expect(also).toHaveBeenCalledTimes(1);
  });
});

describe("the timer", () => {
  it("runs every minute once started", async () => {
    vi.useFakeTimers();
    try {
      db.seed("contactAttempt", { id: "x", stepKey: "x", organizationId: "a", channel: "EMAIL", state: "CLAIMED", units: 1, claimedAt: new Date(Date.now() - 121_000) });
      startEmailSweep();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(attempts()[0].state).toBe("UNKNOWN");
    } finally {
      vi.useRealTimers();
    }
  });

  // Which rows the SQL marks is proven in tests/integration/repeat-emails.check.mjs.
  it("expires only old claims, then marks both kinds of send", async () => {
    const old = new Date(Date.now() - 121_000);
    const attempt = (id: string, over: Row) =>
      db.seed("contactAttempt", { id, stepKey: id, organizationId: "a", channel: "EMAIL", state: "CLAIMED", units: 1, claimedAt: old, recipientId: id, ...over });
    attempt("stale", {});
    // Longer ago than a request may take (30 s), but it may still be saving.
    attempt("fresh", { claimedAt: new Date(Date.now() - 60_000) });
    attempt("foreign", { state: "UNKNOWN" });
    attempt("sent", { state: "UNKNOWN" });
    attempt("campaign", { state: "UNKNOWN" });
    for (const [id, organizationId, status] of [["stale", "a", "QUEUED"], ["fresh", "a", "QUEUED"], ["foreign", "b", "QUEUED"], ["sent", "a", "SENT"]]) {
      db.seed("coldSend", { id, organizationId, status });
    }
    db.seed("emailSend", { id: "campaign", organizationId: "a", status: "QUEUED" });

    await emailSweep();

    expect(Object.fromEntries(sends().map((s) => [s.id, s.status]))).toEqual({ stale: "UNKNOWN", fresh: "QUEUED", foreign: "QUEUED", sent: "SENT" });
    expect(db.row("emailSend", "campaign")!.status).toBe("UNKNOWN");
    expect(db.row("contactAttempt", "fresh")!.state).toBe("CLAIMED");
    expect(h.resend).not.toHaveBeenCalled();
  });
});

describe("a refused email costs nothing (CAL-188)", () => {
  const refusal = (status: number, name?: string) => Object.assign(resendError(status), { body: { name } });
  const channels = [
    ["cold", seedCold, () => job()],
    ["outreach", seedOutreach, () => adhoc()],
  ] as const;

  describe.each(channels)("%s", (_name, seed, run) => {
    beforeEach(() => seed());

    it.each([[422, "missing_required_field"], [429, "rate_limit_exceeded"], [403, "validation_error"], [401, "missing_api_key"]])(
      "%i %s: the reservation goes back once",
      async (status, name) => {
        h.resend.mockRejectedValueOnce(refusal(status, name));
        await run();
        expect(h.release).toHaveBeenCalledTimes(1);
        expect(h.release).toHaveBeenCalledWith("a", { ok: true });
      },
    );

    it("sent, or maybe sent: it stays", async () => {
      await run();
      h.resend.mockRejectedValueOnce(refusal(500));
      db.reset();
      seedOrg("a");
      seed();
      await run();
      expect(h.resend).toHaveBeenCalledTimes(2);
      expect(h.release).not.toHaveBeenCalled();
    });

    it("stopped by the spam check: it goes back", async () => {
      h.lint.mockReturnValue({ shouldBlock: true, score: 9, issues: [] });
      await run();
      expect(h.resend).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledTimes(1);
    });

    it("a failure before the claim: it goes back", async () => {
      db.failOnce("contactAttempt", "create", new Error("db"));
      db.failOnce("contactAttempt", "createMany", new Error("db"));
      await Promise.resolve(run()).catch(() => undefined);
      expect(h.cap).toHaveBeenCalledTimes(1);
      expect(h.resend).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalledTimes(1);
    });

    it("while our key is refused, nothing is reserved, generated or asked", async () => {
      noteResendFailure(refusal(401));
      const result = await run();
      expect(h.cap).not.toHaveBeenCalled();
      expect(h.opener).not.toHaveBeenCalled();
      expect(h.resend).not.toHaveBeenCalled();
      expect(attempts()).toEqual([]);
      if (result) expect(result).toMatchObject({ kind: "refused", retry: "later" });
      else expect(inMinutes(recipient().nextSendAt)).toBe(30);
    });
  });

  it.each([
    [401, undefined, true],
    [401, "validation_error", true],
    [403, "restricted_api_key", true],
    [403, "suspended_api_key", true],
    [429, "daily_quota_exceeded", true],
    [429, "monthly_quota_exceeded", true],
    [403, "validation_error", false],
    [403, undefined, false],
    [429, "rate_limit_exceeded", false],
    [422, "invalid_parameter", false],
    [500, "application_error", false],
  ])("%i %s stops everyone: %s", (status, name, stops) => {
    noteResendFailure(refusal(status, name));
    expect(resendPaused()).toBe(stops);
    expect(resendPaused(Date.now() + RESEND_PAUSE_MS + 1_000)).toBe(false);
  });

  it("without a key or a connection everyone waits a minute, never shortening a longer pause", () => {
    const notSent = Object.assign(new Error(), { name: "ResendNotSentError" });
    noteResendFailure(notSent);
    expect([resendPaused(), resendPaused(Date.now() + 61_000)]).toEqual([true, false]);
    noteResendFailure(refusal(401));
    noteResendFailure(notSent);
    expect(resendPaused(Date.now() + 61_000)).toBe(true);
  });

  it("too many requests at once pauses nobody", () => {
    noteResendFailure(Object.assign(new Error(), { name: "ResendNotSentError", busy: true }));
    expect(resendPaused()).toBe(false);
  });

  it("another error never does", () => {
    for (const err of [undefined, null, "x", new Error("x"), { status: 401 }]) noteResendFailure(err);
    expect(resendPaused()).toBe(false);
  });
});

describe("an unread reply (CAL-031)", () => {
  const HOUR = 3_600_000;
  const quiet = () => {
    expect(h.resend).not.toHaveBeenCalled();
    expect([sends(), attempts(), units()]).toEqual([[], [], 0]);
  };
  const marker = () => db.rows("resendWebhookEvent")[0];

  it("cold email: a job queued before waits, and costs nothing; once read, it is sent", async () => {
    seedCold();
    await waitForReply("inbound:1", "a", LOWER);
    await job();
    quiet();
    expect(h.cap).not.toHaveBeenCalled();
    expect(recipient()).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(inMinutes(recipient().nextSendAt)).toBe(30);
    await replyJudged("inbound:1");
    await job();
    expect(h.resend).toHaveBeenCalledOnce();
  });

  it("outreach email waits too, also at a WAIT step", async () => {
    seedOutreach();
    await waitForReply("inbound:1", "a", EMAIL);
    await tick();
    quiet();
    expect(out()).toMatchObject({ status: "ACTIVE", currentStep: 0 });
    expect(inMinutes(out().nextActionAt)).toBe(30);
  });

  it("one that arrives during the work stops the claim, and the spend cap is given back", async () => {
    seedCold();
    seedOutreach();
    // After the first check, before the claim.
    h.cap.mockImplementation(async () => {
      await waitForReply("inbound:1", "a", EMAIL);
      return { ok: true };
    });
    await job();
    expect(await adhoc()).toEqual({ kind: "gone" });
    quiet();
    expect(h.release).toHaveBeenCalledTimes(2);
  });

  it("the wait ends after 12 hours, or never when the text can't be read", async () => {
    seedCold();
    await waitForReply("inbound:1", "a", EMAIL);
    const hours = (marker().processedAt.getTime() - Date.now()) / HOUR;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThanOrEqual(12);
    await prisma.resendWebhookEvent.updateMany({ where: {}, data: { processedAt: new Date(Date.now() - 1) } });
    await job();
    expect(h.resend).toHaveBeenCalledOnce();

    await waitForReply("inbound:1", "a", EMAIL, true);
    await replyJudged("inbound:1");
    expect(marker().processedAt).toBeNull();
    await job({ stepId: "s1" });
    expect(h.resend).toHaveBeenCalledOnce();
  });

  it("holds nobody else: another person, organisation, or another reply that is read", async () => {
    seedCold();
    await waitForReply("inbound:1", "b", EMAIL);
    await waitForReply("inbound:2", "a", "other@prospect.test");
    expect(JSON.stringify(db.rows("resendWebhookEvent"))).not.toMatch(/prospect/i);
    await job();
    expect(h.resend).toHaveBeenCalledOnce();
    // Reading one reply doesn't release the wait for another.
    await waitForReply("inbound:3", "a", EMAIL);
    await waitForReply("inbound:4", "a", EMAIL);
    await replyJudged("inbound:3");
    await job({ stepId: "s1" });
    expect(h.resend).toHaveBeenCalledOnce();
  });
});

describe("the first email a person gets (CAL-219)", () => {
  const first = () => h.lint.mock.calls.map((c) => c[0].isFirstStep);
  const seedSend = (over: Row = {}) =>
    db.seed("coldSend", { id: "before", organizationId: "a", recipientId: "r", stepId: "gone", status: "SENT", createdAt: new Date(0), ...over });

  it("cold email: step 0 is first, the next step isn't", async () => {
    seedCold();
    await job();
    await job({ stepId: "s1" });
    expect(first()).toEqual([true, false]);
    expect(h.resend).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["nothing was sent", null],
    ["the earlier step was skipped", { status: "SKIPPED" }],
    ["the earlier one was refused", { status: "FAILED" }],
    ["another person got one", { recipientId: "other" }],
    ["another organisation holds the row", { organizationId: "b" }],
  ])("cold email: a later step is first when %s", async (_what, send) => {
    seedCold();
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { currentStep: 1 } });
    if (send) seedSend(send);
    await job({ stepId: "s1" });
    expect(first()).toEqual([true]);
    expect(h.resend).toHaveBeenCalledOnce();
  });

  it.each(["QUEUED", "UNKNOWN", "SENT", "BOUNCED", "COMPLAINED"])("cold email: not first after one that is %s", async (status) => {
    seedCold();
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { currentStep: 1 } });
    seedSend({ status });
    await job({ stepId: "s1" });
    expect(first()).toEqual([false]);
  });

  it("cold email: not first when the step that was sent has been deleted with its row", async () => {
    seedCold();
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { currentStep: 1, threadId: "re-0" } });
    await job({ stepId: "s1" });
    expect(first()).toEqual([false]);
  });

  it("cold email: threads with the email that was sent, not with a skipped row", async () => {
    seedCold();
    await prisma.coldRecipient.update({ where: { id: "r" }, data: { currentStep: 1 } });
    seedSend({ id: "skipped", status: "SKIPPED", providerMessageId: null });
    seedSend({ id: "sent", providerMessageId: "re-0", createdAt: new Date(1) });
    await job({ stepId: "s1" });
    expect(h.resend.mock.calls[0][0].in_reply_to).toBe("<re-0@resend.dev>");
  });

  it("outreach: a second email isn't first", async () => {
    seedOutreach();
    await tick();
    await prisma.outreachStep.update({ where: { id: "os1" }, data: { kind: "EMAIL", subjectTemplate: "Again", bodyTemplate: "<p>Again</p>" } });
    await prisma.outreachRecipient.update({ where: { id: "o1" }, data: { nextActionAt: new Date(0) } });
    await tick();
    expect(first()).toEqual([true, false]);
  });

  it("outreach: the first email is first, also at a later step", async () => {
    seedOutreach();
    await prisma.outreachStep.update({ where: { id: "os0" }, data: { order: 5 } });
    await prisma.outreachRecipient.update({ where: { id: "o1" }, data: { currentStep: 5 } });
    await tick();
    expect(first()).toEqual([true]);
    expect(h.resend).toHaveBeenCalledOnce();
  });
});

describe("what stops a whole sequence (CAL-222)", () => {
  const refused = (status: number, name?: string) => Object.assign(resendError(status), { body: { name } });
  const seedKind = { cold: seedCold, outreach: () => seedOutreach() };
  const runKind = { cold: () => job(), outreach: () => tick() };
  const paused = { cold: () => db.row("coldSequence", "seq")!.status, outreach: () => db.row("outreachSequence", "out")!.status };
  const audits = () => db.rows("auditLog").map((r) => r.action);

  describe.each(["cold", "outreach"] as const)("%s", (kind) => {
    it("Resend refuses the customer's own domain: paused with a reason, given back, sent after a resume", async () => {
      seedKind[kind]();
      h.domainOf = "a";
      h.resend.mockRejectedValueOnce(refused(403, "validation_error"));
      await runKind[kind]();
      expect([paused[kind](), audits()]).toEqual(["PAUSED", ["WORK_PAUSED_SENDER_DOMAIN"]]);
      expect([sends().filter((s) => s.status !== "SKIPPED").length, units(), h.release.mock.calls.length]).toEqual([0, 0, 1]);

      await prisma.coldSequence.updateMany({ where: { id: "seq" }, data: { status: "RUNNING" } });
      await prisma.outreachSequence.updateMany({ where: { id: "out" }, data: { status: "RUNNING" } });
      await prisma.outreachRecipient.updateMany({ where: { id: "o1" }, data: { nextActionAt: new Date(0) } });
      await runKind[kind]();
      expect(sends().map((s) => s.status)).toEqual(["SENT"]);
    });

    it.each([
      ["a pool domain", null, 403, "validation_error"],
      ["another organisation's domain", "b", 403, "validation_error"],
      ["a limit", "a", 429, "rate_limit_exceeded"],
      ["another refusal", "a", 403, undefined],
    ])("%s: not paused, tried again", async (_what, domainOf, status, name) => {
      seedKind[kind]();
      h.domainOf = domainOf;
      h.resend.mockRejectedValueOnce(refused(status as number, name as string | undefined));
      await runKind[kind]();
      expect([paused[kind](), audits()]).toEqual(["RUNNING", []]);
    });

    const block = () => h.lint.mockReturnValueOnce({ shouldBlock: true, score: 90, issues: [{ code: "x" }] });
    const before = (statuses: string[], over: Row = {}) => {
      const sequenceId = kind === "cold" ? "seq" : "osh_out";
      statuses.forEach((status, i) =>
        db.seed("coldSend", {
          id: `b${i}`, organizationId: "a", sequenceId, recipientId: `p${i}`, email: `p${i}@x.test`, status,
          skipReason: status === "SKIPPED" ? "spam_lint:90:x" : null, createdAt: new Date(1_000 + i), ...over,
        }),
      );
    };
    const S = "SKIPPED";
    it.each([
      ["four before it", [S, S, S, S], {}, "PAUSED"],
      ["only three", [S, S, S], {}, "RUNNING"],
      ["one was sent in between", [S, S, S, "SENT", S], {}, "RUNNING"],
      ["skipped for another reason", [S, S, S, S], { skipReason: "suppressed:X" }, "RUNNING"],
      ["stopped before the last resume", [S, S, S, S], { createdAt: new Date(400) }, "RUNNING"],
      ["an older one was sent", ["SENT", S, S, S, S], {}, "PAUSED"],
      ["another one is under way", [S, S, S, S, "QUEUED"], {}, "PAUSED"],
      ["another organisation's", [S, S, S, S], { organizationId: "b" }, "RUNNING"],
      ["another sequence's", [S, S, S, S], { sequenceId: "other" }, "RUNNING"],
    ])("spam words in one person's data, %s", async (_what, statuses, over, expected) => {
      seedKind[kind]();
      // Resumed, or an email sent, at this time.
      await prisma.coldSequence.updateMany({ where: { id: "seq" }, data: { updatedAt: new Date(500) } });
      await prisma.outreachSequence.updateMany({ where: { id: "out" }, data: { updatedAt: new Date(500) } });
      before(statuses as string[], over);
      block();
      await runKind[kind]();
      expect(paused[kind]()).toBe(expected);
      expect(audits()).toEqual(expected === "PAUSED" ? ["WORK_PAUSED_SPAM_CHECK"] : []);
      // This person is stopped either way.
      expect(kind === "cold" ? recipient().status : out().status).toBe(kind === "cold" ? "SKIPPED" : "STOPPED");
    });
  });
});
