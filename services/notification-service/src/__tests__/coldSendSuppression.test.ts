/**
 * CAL-038 — the send-side half of the legal control: a suppressed recipient is
 * never mailed by either cold-send path, and both ask about the SENDING org (an
 * attributed bounce is now scoped to that org).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";
import { prisma } from "@callora/shared";

const h = vi.hoisted(() => ({
  isSuppressed: vi.fn(),
  sendResendEmail: vi.fn(),
  allocateSender: vi.fn(),
}));

vi.mock("../../../../shared/src/prisma/index", async () => ({
  default: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("@callora/shared", async () => ({
  ...(await vi.importActual<object>("@callora/shared")),
  prisma: (await vi.importActual<any>("../../../../tests/_helpers/fake-org-db")).fakeOrgDb(),
}));
vi.mock("../lib/email.js", () => ({ isSuppressed: h.isSuppressed }));
vi.mock("../lib/senderPool.js", () => ({ allocateSender: h.allocateSender, recordSenderUse: vi.fn(async () => undefined) }));
vi.mock("../lib/coldEmailBilling.js", () => ({
  assertColdEmailSpendCap: vi.fn(async () => ({ ok: true })),
  releaseColdEmailSpend: vi.fn(async () => undefined),
  reportColdEmailSend: vi.fn(async () => undefined),
}));
vi.mock("../lib/resendClient.js", () => ({
  sendResendEmail: h.sendResendEmail,
  ResendError: class ResendError extends Error {
    status = 500;
  },
}));
vi.mock("../lib/coldEmailAi.js", () => ({ generateOpener: vi.fn(async () => null) }));
vi.mock("../lib/coldEmailRender.js", () => ({
  renderColdEmail: vi.fn(() => ({ subject: "Hello", html: "<p>Hi</p>", text: "Hi", headers: {} })),
}));
vi.mock("../lib/replyToken.js", () => ({ buildReplyTo: vi.fn(() => undefined) }));
vi.mock("../lib/spamLinter.js", () => ({ lintColdEmail: vi.fn(() => ({ shouldBlock: false, score: 0, issues: [] })) }));
vi.mock("../lib/coldEmailWindow.js", () => ({ isWithinWindow: vi.fn(() => true), nextWindowStart: vi.fn(() => new Date()) }));

import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { dispatchAdhocColdSend } from "../workers/coldSendAdhoc.js";

const EMAIL = "jane@prospect.test";
process.env.COLD_EMAIL_SENDING_ENABLED = "true";

const ORG = "org-b";
function seed(sequence: Record<string, unknown> = {}) {
  db.reset();
  db.seed("plan", { id: "plan", maxEmailsPerMonth: null });
  db.seed("organization", { id: ORG, status: "ACTIVE", gdprDeletedAt: null });
  db.seed("subscription", { id: "sub", organizationId: ORG, planId: "plan" });
  db.seed("coldSequence", { id: "seq-1", organizationId: ORG, deletedAt: null, status: "RUNNING", personaFromName: "Sam", totalSent: 0, ...sequence });
  db.seed("coldSequenceStep", { id: "step-1", sequenceId: "seq-1", order: 0, subjectTemplate: "Hello", bodyTemplate: "<p>Hi there</p>", textBodyTemplate: null, useAiOpener: false, threadWithPrev: false });
  db.seed("coldRecipient", { id: "rcpt-1", sequenceId: "seq-1", organizationId: ORG, status: "ACTIVE", currentStep: 0, email: EMAIL, assignedSenderId: null, vars: {} });
  db.seed("outreachSequence", { id: "out-1", organizationId: ORG, status: "RUNNING", totalSent: 0, personaFromName: "Sam", ...sequence });
  db.seed("outreachRecipient", { id: "out-rcpt-1", sequenceId: "out-1", organizationId: ORG, email: EMAIL, status: "ACTIVE", currentStep: 0 });
}
// The shape of tests/_helpers/fake-org-db.ts; importing its type would leave tsc's rootDir.
type Row = Record<string, any>;
const db = prisma as unknown as {
  reset(): void;
  seed(model: string, ...rows: Row[]): void;
  rows(model: string): Row[];
  row(model: string, id: string): Row | undefined;
};

beforeEach(() => {
  vi.clearAllMocks();
  h.allocateSender.mockResolvedValue({ sender: { id: "snd-1", fromEmail: "sales@b.test", replyToEmail: null }, domain: { id: "dom-1" } });
  h.sendResendEmail.mockResolvedValue({ id: "resend-1" });
  seed();
});

/** Units held by the month's usage row. */
const metered = () => db.rows("usageRecord").reduce((n, r) => n + r.emailsSent, 0);

const sequenceStep = () =>
  coldSendDispatch({
    data: { recipientId: "rcpt-1", sequenceId: "seq-1", organizationId: "org-b", stepId: "step-1" },
  } as unknown as Job<never>);

const outreachStep = () =>
  dispatchAdhocColdSend({
    organizationId: "org-b",
    recipientEmail: EMAIL,
    vars: {},
    subjectTemplate: "Hello",
    bodyTemplate: "<p>Hi</p>",
    textBodyTemplate: null,
    useAiOpener: false,
    outreachRecipientId: "out-rcpt-1",
    outreachSequenceId: "out-1",
    stepOrder: 0,
  });

describe("coldSendDispatch", () => {
  it("never sends to a suppressed recipient: records SKIPPED and stops the recipient", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: true, reason: "BOUNCED" });
    await sequenceStep();

    expect(h.isSuppressed).toHaveBeenCalledWith(EMAIL, "org-b");
    expect(h.sendResendEmail).not.toHaveBeenCalled();
    expect(metered()).toBe(0);
    expect(db.rows("contactAttempt")).toEqual([]);
    expect(db.rows("coldSend")).toEqual([
      expect.objectContaining({ organizationId: "org-b", status: "SKIPPED", skipReason: "suppressed:BOUNCED" }),
    ]);
    expect(db.row("coldRecipient", "rcpt-1")).toMatchObject({ status: "UNSUBSCRIBED", nextSendAt: null });
  });

  it("control: the same job sends when the recipient isn't suppressed", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: false });
    await sequenceStep();
    expect(h.sendResendEmail).toHaveBeenCalledTimes(1);
  });
});

describe("dispatchAdhocColdSend", () => {
  it("never sends to a suppressed recipient and creates no ColdSend", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: true, reason: "BOUNCED" });

    expect(await outreachStep()).toEqual({ kind: "suppressed" });
    expect(h.isSuppressed).toHaveBeenCalledWith(EMAIL, "org-b");
    expect(h.sendResendEmail).not.toHaveBeenCalled();
    expect(metered()).toBe(0);
    expect(db.rows("contactAttempt")).toEqual([]);
    expect(db.rows("coldSend")).toEqual([]);
  });

  it("control: the same input sends when the recipient isn't suppressed", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: false });
    expect(await outreachStep()).toEqual({ kind: "sent", coldSendId: db.rows("coldSend")[0].id });
    expect(h.sendResendEmail).toHaveBeenCalledTimes(1);
  });
});
