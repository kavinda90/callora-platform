/**
 * CAL-038 — the send-side half of the legal control: a suppressed recipient is
 * never mailed by either cold-send path, and both ask about the SENDING org (an
 * attributed bounce is now scoped to that org).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Job } from "bullmq";

const h = vi.hoisted(() => ({
  db: {
    coldRecipient: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    coldSequence: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    coldSequenceStep: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    coldSend: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn() },
    outreachSequence: { findUnique: vi.fn() },
  },
  meterAndCharge: vi.fn(),
  isSuppressed: vi.fn(),
  sendResendEmail: vi.fn(),
  allocateSender: vi.fn(),
}));

vi.mock("@callora/shared", () => ({
  prisma: h.db,
  meterAndCharge: h.meterAndCharge,
  isOrgBlocked: async () => false,
  QuotaExceededError: class QuotaExceededError extends Error {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../lib/email.js", () => ({ isSuppressed: h.isSuppressed }));
vi.mock("../lib/senderPool.js", () => ({ allocateSender: h.allocateSender, recordSenderUse: vi.fn(async () => undefined) }));
vi.mock("../lib/coldEmailBilling.js", () => ({
  assertColdEmailSpendCap: vi.fn(async () => ({ ok: true })),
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

beforeEach(() => {
  vi.clearAllMocks();
  h.allocateSender.mockResolvedValue({ sender: { id: "snd-1", fromEmail: "sales@b.test", replyToEmail: null }, domain: { id: "dom-1" } });
  h.sendResendEmail.mockResolvedValue({ id: "resend-1" });
  h.db.coldSend.create.mockResolvedValue({ id: "cs-1" });
  h.db.coldRecipient.findUnique.mockResolvedValue({
    id: "rcpt-1",
    status: "ACTIVE", currentStep: 0,
    email: EMAIL,
    assignedSenderId: null,
    vars: {},
    sequence: { id: "seq-1", deletedAt: null, status: "RUNNING", personaFromName: "Sam" },
  });
  h.db.coldSequenceStep.findUnique.mockResolvedValue({
    id: "step-1", order: 0, subjectTemplate: "Hello", bodyTemplate: "<p>Hi</p>", useAiOpener: false,
  });
  h.db.coldSequenceStep.findFirst.mockResolvedValue(null);
  h.db.coldSequenceStep.create.mockResolvedValue({ id: "step-shadow" });
  h.db.coldSequence.findUnique.mockResolvedValue({ id: "osh_out-1" });
  h.db.outreachSequence.findUnique.mockResolvedValue({ personaFromName: "Sam" });
});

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
    isFirstStep: true,
  });

describe("coldSendDispatch", () => {
  it("never sends to a suppressed recipient: records SKIPPED and stops the recipient", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: true, reason: "BOUNCED" });
    await sequenceStep();

    expect(h.isSuppressed).toHaveBeenCalledWith(EMAIL, "org-b");
    expect(h.sendResendEmail).not.toHaveBeenCalled();
    expect(h.meterAndCharge).not.toHaveBeenCalled();
    expect(h.db.coldSend.create).toHaveBeenCalledTimes(1);
    expect(h.db.coldSend.create.mock.calls[0][0].data).toMatchObject({
      organizationId: "org-b",
      status: "SKIPPED",
      skipReason: "suppressed:BOUNCED",
    });
    expect(h.db.coldRecipient.update).toHaveBeenCalledWith({
      where: { id: "rcpt-1" },
      data: { status: "UNSUBSCRIBED", nextSendAt: null },
    });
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

    expect(await outreachStep()).toEqual({ ok: false, error: "suppressed:BOUNCED" });
    expect(h.isSuppressed).toHaveBeenCalledWith(EMAIL, "org-b");
    expect(h.sendResendEmail).not.toHaveBeenCalled();
    expect(h.meterAndCharge).not.toHaveBeenCalled();
    expect(h.db.coldSend.create).not.toHaveBeenCalled();
  });

  it("control: the same input sends when the recipient isn't suppressed", async () => {
    h.isSuppressed.mockResolvedValue({ suppressed: false });
    expect(await outreachStep()).toEqual({ ok: true, coldSendId: "cs-1" });
    expect(h.sendResendEmail).toHaveBeenCalledTimes(1);
  });
});
