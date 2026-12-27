/**
 * CAL-032 — both cold-send paths put the per-send reply token in Reply-To,
 * built from the id of the ColdSend row they just created.
 *
 * The workers are exercised for real; every collaborator that costs money or
 * talks to a vendor is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Job } from "bullmq";
import crypto from "node:crypto";
import { prisma } from "@callora/shared";

const h = vi.hoisted(() => ({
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
vi.mock("../lib/email.js", () => ({ isSuppressed: vi.fn(async () => ({ suppressed: false })) }));
vi.mock("../lib/coldEmailAi.js", () => ({ generateOpener: vi.fn(async () => null) }));
vi.mock("../lib/spamLinter.js", () => ({ lintColdEmail: vi.fn(() => ({ shouldBlock: false, score: 0, issues: [] })) }));
vi.mock("../lib/coldEmailWindow.js", () => ({ isWithinWindow: vi.fn(() => true), nextWindowStart: vi.fn(() => new Date()) }));

import { coldSendDispatch } from "../workers/coldSendWorker.js";
import { dispatchAdhocColdSend } from "../workers/coldSendAdhoc.js";
import { replyAddressFor, parseReplyToken } from "../lib/replyToken.js";

const KEY = "worker-test-track-secret-0123456789";
const DOMAIN = "reply.callora-test.example";
const ORG = "org-1";
const EMAIL = "jane@prospect.test";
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
/** The id of the ColdSend row the worker wrote. */
const sendId = () => db.rows("coldSend")[0].id as string;
const macOf = (id: string) =>
  crypto.createHmac("sha256", KEY).update(`cold-reply:v1:${id}`).digest("hex").slice(0, 24);
const expectedToken = (id: string) => `r-${id}-${macOf(id)}@${DOMAIN}`;

function sentReplyTo(): unknown {
  expect(h.sendResendEmail).toHaveBeenCalledTimes(1);
  return h.sendResendEmail.mock.calls[0][0].reply_to;
}

function arrange(opts: { personaReplyTo?: string | null; senderReplyTo?: string | null }) {
  h.allocateSender.mockResolvedValue({
    sender: { id: "sender-1", fromEmail: "sales@acme.test", replyToEmail: opts.senderReplyTo ?? null },
    domain: { id: "dom-1" },
  });
  h.sendResendEmail.mockResolvedValue({ id: "resend-uuid-1" });
}

let personaName: string;
const NAME_WITH_ADDRESS = "B Ltd <billing@b.test>"; // CAL-119
const sentFrom = () => h.sendResendEmail.mock.calls[0][0].from;

beforeEach(() => {
  personaName = "Sam";
  vi.clearAllMocks();
  vi.stubEnv("COLD_EMAIL_SENDING_ENABLED", "true");
  vi.stubEnv("COLD_EMAIL_TRACK_SECRET", KEY);
  vi.stubEnv("NEXTAUTH_SECRET", "nextauth-test-secret-0123456789");
  vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", DOMAIN);
});
afterEach(() => vi.unstubAllEnvs());

describe("coldSendDispatch (sequence step)", () => {
  function arrangeSequence(personaReplyTo: string | null, senderReplyTo: string | null = null) {
    arrange({ senderReplyTo });
    seed({ personaFromName: personaName, personaReplyTo, personaSignatureHtml: null });
  }
  const run = () =>
    coldSendDispatch({
      data: { recipientId: "rcpt-1", sequenceId: "seq-1", organizationId: "org-1", stepId: "step-1" },
    } as unknown as Job<never>);

  it("with nothing configured, sends [sender fromEmail, token of the ColdSend row it just created]", async () => {
    arrangeSequence(null);
    await run();

    expect(sentReplyTo()).toEqual(["sales@acme.test", expectedToken(sendId())]);
    expect(parseReplyToken((sentReplyTo() as string[])[1])).toBe(sendId());
    expect((sentReplyTo() as string[])[1]).toBe(replyAddressFor(sendId()));
  });

  it("lists personaReplyTo first, then the token", async () => {
    arrangeSequence("persona@acme.test", "sender-level@acme.test");
    await run();
    expect(sentReplyTo()).toEqual(["persona@acme.test", expectedToken(sendId())]);
  });

  it("falls back to the sender's replyToEmail, first, when there is no persona reply-to", async () => {
    arrangeSequence(null, "sender-level@acme.test");
    await run();
    expect(sentReplyTo()).toEqual(["sender-level@acme.test", expectedToken(sendId())]);
  });

  it("drops a persona reply-to that is another send's token address (AC 5)", async () => {
    arrangeSequence(expectedToken("cmothersend00000000000002"));
    await run();
    expect(sentReplyTo()).toBe(expectedToken(sendId()));
  });

  it("drops a persona reply-to on the reply domain (AC 5)", async () => {
    arrangeSequence(`anything@${DOMAIN}`);
    await run();
    expect(sentReplyTo()).toBe(expectedToken(sendId()));
  });

  it("with the reply domain unset, Reply-To is exactly today's value", async () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    arrangeSequence("persona@acme.test");
    await run();
    expect(sentReplyTo()).toBe("persona@acme.test");
  });

  it("with the reply domain unset and nothing configured, Reply-To is absent", async () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    arrangeSequence(null);
    await run();
    expect(sentReplyTo()).toBeUndefined();
  });

  it("a persona name that holds another address can't become the sender", async () => {
    personaName = NAME_WITH_ADDRESS;
    arrangeSequence(null);
    await run();
    expect(sentFrom()).toBe("B Ltd billing b.test <sales@acme.test>");
  });
});

describe("dispatchAdhocColdSend (outreach)", () => {
  function arrangeAdhoc(personaReplyTo: string | null, senderReplyTo: string | null = null) {
    arrange({ senderReplyTo });
    seed({ personaFromName: personaName, personaReplyTo, personaSignatureHtml: null });
  }
  const run = () =>
    dispatchAdhocColdSend({
      organizationId: "org-1",
      recipientEmail: "jane@prospect.test",
      vars: {},
      subjectTemplate: "Hello",
      bodyTemplate: "<p>Hi there</p>",
      textBodyTemplate: null,
      useAiOpener: false,
      outreachRecipientId: "out-rcpt-1",
      outreachSequenceId: "out-1",
      stepOrder: 0,
    });

  it("with nothing configured, sends [sender fromEmail, token of the ColdSend row it just created]", async () => {
    arrangeAdhoc(null);
    const result = await run();

    expect(result).toEqual({ kind: "sent", coldSendId: sendId() });
    expect(sentReplyTo()).toEqual(["sales@acme.test", expectedToken(sendId())]);
    expect(parseReplyToken((sentReplyTo() as string[])[1])).toBe(sendId());
  });

  it("lists the outreach persona's reply-to first, then the token", async () => {
    arrangeAdhoc("persona@acme.test");
    await run();
    expect(sentReplyTo()).toEqual(["persona@acme.test", expectedToken(sendId())]);
  });

  it("falls back to the sender's replyToEmail, first", async () => {
    arrangeAdhoc(null, "sender-level@acme.test");
    await run();
    expect(sentReplyTo()).toEqual(["sender-level@acme.test", expectedToken(sendId())]);
  });

  it("drops a persona reply-to that is another send's token address (AC 5)", async () => {
    arrangeAdhoc(expectedToken("cmothersend00000000000002"));
    await run();
    expect(sentReplyTo()).toBe(expectedToken(sendId()));
  });

  it("with the reply domain unset, Reply-To is exactly today's value", async () => {
    vi.stubEnv("COLD_EMAIL_REPLY_DOMAIN", "");
    arrangeAdhoc("persona@acme.test");
    await run();
    expect(sentReplyTo()).toBe("persona@acme.test");
  });

  it("a persona name that holds another address can't become the sender", async () => {
    personaName = NAME_WITH_ADDRESS;
    arrangeAdhoc(null);
    await run();
    expect(sentFrom()).toBe("B Ltd billing b.test <sales@acme.test>");
  });
});
