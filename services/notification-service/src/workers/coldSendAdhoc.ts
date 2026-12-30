/**
 * Ad-hoc cold-send helper for the outreach orchestrator — Wave D.
 *
 * Bypasses the ColdSequence / ColdRecipient state machine: takes a fully
 * resolved (recipient, step) and runs the same claim + spend-cap + render +
 * lint + Resend dispatch path as `coldSendDispatch` (CAL-169). Says what
 * happened; the outreach orchestrator moves its recipient.
 *
 * No ColdRecipient row is created — the OutreachRecipient IS the recipient.
 * For the ColdSend foreign keys (sequenceId, recipientId, stepId) we point
 * at the outreach ids in a "shadow" form via a placeholder ColdSequence /
 * ColdSequenceStep / ColdRecipient that share the outreach ids 1:1. To
 * avoid a schema migration the helper auto-creates these placeholders the
 * first time an outreach EMAIL step fires for a given (sequence, step,
 * recipient) tuple. Placeholders are flagged via name="__outreach_shadow__".
 *
 * This keeps every existing query (webhook mapping, tracking, suppression)
 * working unchanged — to the rest of the system the send looks identical
 * to a regular cold send.
 */

import {
  type Prisma,
  prisma,
  logger,
  reportError,
} from "@callora/shared";
import { allocateSender, recordSenderUse } from "../lib/senderPool.js";
import {
  renderColdEmail,
  type RenderArgs,
} from "../lib/coldEmailRender.js";
import { sendResendEmail, ResendError } from "../lib/resendClient.js";
import { isFirstEmail } from "../lib/firstEmail.js";
import { hasUnreadReply } from "../lib/unreadReply.js";
import { isSuppressed } from "../lib/email.js";
import { buildReplyTo } from "../lib/replyToken.js";
import { generateOpener } from "../lib/coldEmailAi.js";
import { lintColdEmail } from "../lib/spamLinter.js";
import {
  assertColdEmailSpendCap,
  releaseColdEmailSpend,
  reportColdEmailSend,
  type CapResult,
} from "../lib/coldEmailBilling.js";
import { nothingLeftToSendFrom } from "../lib/poolUse.js";
import { onlySpamStops } from "../lib/spamStops.js";
import { noteResendFailure, ownDomainRefused, resendPaused } from "../lib/resendPause.js";
import { formatFrom } from "../lib/senderAddress.js";
import { coldSendingEnabled } from "../lib/coldSending.js";
import { SHADOW_NAME, type PauseAction } from "../lib/pauseBlockedOrgs.js";
import {
  assertEmailQuota,
  claimEmails,
  findEmailAttempt,
  newSendId,
  outcomeOf,
  outreachStepKey,
  outreachStepPrefix,
  settleEmail,
  StepGoneError,
  type AttemptState,
  type Outcome,
} from "../lib/emailClaim.js";

async function ensureShadowSequence(
  outreachSequenceId: string,
  organizationId: string,
  fromName: string,
): Promise<string> {
  // Pick id deterministically so re-creation is a no-op via upsert.
  const id = `osh_${outreachSequenceId}`;
  const existing = await prisma.coldSequence.findFirst({ where: { id, organizationId } });
  if (existing) return id;
  await prisma.coldSequence.create({
    data: {
      id,
      organizationId,
      name: SHADOW_NAME,
      personaFromName: fromName,
      status: "RUNNING",
    },
  });
  return id;
}

async function ensureShadowRecipient(args: {
  shadowSequenceId: string;
  organizationId: string;
  email: string;
  vars: Record<string, unknown>;
}): Promise<string> {
  const existing = await prisma.coldRecipient.findUnique({
    where: {
      sequenceId_email: {
        sequenceId: args.shadowSequenceId,
        email: args.email,
      },
    },
  });
  if (existing) return existing.id;
  const created = await prisma.coldRecipient.create({
    data: {
      sequenceId: args.shadowSequenceId,
      organizationId: args.organizationId,
      email: args.email,
      vars: args.vars as Prisma.InputJsonValue,
      status: "ACTIVE",
    },
  });
  return created.id;
}

export interface AdhocSendInput {
  organizationId: string;
  recipientEmail: string;
  vars: Record<string, unknown>;
  subjectTemplate: string;
  bodyTemplate: string;
  textBodyTemplate: string | null;
  useAiOpener: boolean;
  fromNamePersona?: string;
  outreachRecipientId: string;
  outreachSequenceId: string;
  stepOrder: number;
}

/**
 * `refused` says when to ask again: `soon` after a check of ours, `later` when
 * Resend certainly didn't get it, `never` when it refused for good.
 */
export type AdhocSendResult =
  | { kind: "sent"; coldSendId: string }
  | { kind: "unknown" }
  | { kind: "taken"; state: AttemptState; coldSendId: string | null }
  | { kind: "suppressed" }
  /** Replied, or the sequence was paused, since the tick read them. */
  | { kind: "gone" }
  /** Everyone else in the sequence would be refused too. `stop`: this person is done all the same. */
  | { kind: "pause"; action: PauseAction; stop?: true }
  | { kind: "refused"; retry: "soon" | "later" | "never"; error: string };

const soon = (error: string): AdhocSendResult => ({ kind: "refused", retry: "soon", error });

function onQuotaError(err: unknown): AdhocSendResult {
  if ((err as { name?: string })?.name !== "QuotaExceededError") throw err;
  const { blocked } = err as { blocked?: boolean };
  return { kind: "pause", action: blocked ? "WORK_PAUSED_ORG_BLOCKED" : "WORK_PAUSED_EMAIL_QUOTA" };
}

/** What an earlier run left for this step, or null if it may be sent. */
async function earlierResult(input: AdhocSendInput, stepKey: string): Promise<AdhocSendResult | null> {
  const { organizationId } = input;
  const attempt = await findEmailAttempt(organizationId, stepKey);
  if (attempt && attempt.state !== "RELEASED") {
    return { kind: "taken", state: attempt.state, coldSendId: attempt.recipientId };
  }
  if (attempt) {
    // Given back with a FAILED row: refused for good. Otherwise no row is left.
    const refused = await prisma.coldSend.findFirst({
      where: { id: attempt.recipientId ?? "", organizationId, status: "FAILED" },
      select: { id: true },
    });
    return refused ? { kind: "refused", retry: "never", error: "refused" } : null;
  }

  // Sent before there were claims? Those rows don't say for which step.
  const claimed = await prisma.contactAttempt.findFirst({
    where: {
      organizationId,
      channel: "EMAIL",
      destination: input.recipientEmail.toLowerCase(),
      stepKey: { startsWith: outreachStepPrefix(input.outreachSequenceId) },
    },
    select: { id: true },
  });
  if (claimed) return null;
  const where = {
    organizationId,
    sequenceId: `osh_${input.outreachSequenceId}`,
    email: { in: [input.recipientEmail, input.recipientEmail.toLowerCase()] },
  };
  const old = await prisma.coldSend.findFirst({
    where: { ...where, status: { not: "SKIPPED" } },
    select: { id: true },
  });
  if (!old) return null;
  await prisma.coldSend.updateMany({ where: { ...where, status: "QUEUED" }, data: { status: "UNKNOWN" } });
  return { kind: "unknown" };
}

interface Reached {
  /** Reserved for an email that certainly hasn't gone out: given back at the end (CAL-188). */
  unspent?: CapResult;
}

export async function dispatchAdhocColdSend(input: AdhocSendInput): Promise<AdhocSendResult> {
  const reached: Reached = {};
  try {
    return await dispatchStep(input, reached);
  } finally {
    if (reached.unspent) await releaseColdEmailSpend(input.organizationId, reached.unspent);
  }
}

async function dispatchStep(input: AdhocSendInput, reached: Reached): Promise<AdhocSendResult> {
  // First, so nothing is reserved, metered or generated (CAL-126).
  if (!coldSendingEnabled()) return soon("cold_email_off");
  const { organizationId } = input;

  // Resolve persona from the OutreachSequence (so the "from" matches the
  // tenant's chosen persona without us needing to pass it through).
  const outreachSeq = await prisma.outreachSequence.findFirst({
    where: { id: input.outreachSequenceId, organizationId },
    select: { personaFromName: true, personaReplyTo: true, personaSignatureHtml: true, updatedAt: true },
  });
  if (!outreachSeq) return soon("sequence_missing");
  const fromName = input.fromNamePersona || outreachSeq.personaFromName || "Callora";

  // Suppression
  const sup = await isSuppressed(input.recipientEmail, organizationId);
  if (sup.suppressed) return { kind: "suppressed" };

  // Before anything is reserved or generated, so that a repeated step costs nothing.
  const stepKey = outreachStepKey(input.outreachSequenceId, input.stepOrder, input.recipientEmail);
  const earlier = await earlierResult(input, stepKey);
  if (earlier) return earlier;

  // Resend refuses everything we send: don't reserve or pay for anything (CAL-188).
  if (resendPaused()) return { kind: "refused", retry: "later", error: "resend_paused" };

  // Allocate sender (prefer tenant-owned)
  const allocated = await allocateSender(null, organizationId);
  if (!allocated) {
    return (await nothingLeftToSendFrom(organizationId))
      ? { kind: "pause", action: "WORK_PAUSED_POOL_CLOSED" }
      : soon("no_sender_capacity");
  }

  // Before the spend cap is reserved and an opener is paid for.
  try {
    await assertEmailQuota(organizationId);
  } catch (err) {
    return onQuotaError(err);
  }

  // Spend cap
  const cap = await assertColdEmailSpendCap(organizationId).catch(() => null);
  if (!cap) return { kind: "refused", retry: "later", error: "spend_cap_check_failed" };
  // Paused: looked at again and again, they would hold up other customers' people.
  if (!cap.ok) return { kind: "pause", action: "WORK_PAUSED_SPEND_CAP" };
  reached.unspent = cap;

  // AI opener, kept on the recipient so that another try doesn't pay again.
  let vars = input.vars;
  if (input.useAiOpener && vars.aiOpener === undefined) {
    const aiOpener = await generateOpener(
      { recipientEmail: input.recipientEmail, vars },
      organizationId,
    );
    if (aiOpener !== null) {
      vars = { ...vars, aiOpener };
      await prisma.outreachRecipient.updateMany({
        where: { id: input.outreachRecipientId, organizationId },
        data: { vars: vars as Prisma.InputJsonValue },
      });
    }
  }

  // Shadow rows (so ColdSend FKs satisfy). The step is written with the claim.
  const shadowSeqId = await ensureShadowSequence(
    input.outreachSequenceId,
    organizationId,
    fromName,
  );
  const shadowRecipientId = await ensureShadowRecipient({
    shadowSequenceId: shadowSeqId,
    organizationId,
    email: input.recipientEmail,
    vars,
  });

  // Render
  const sendId = newSendId();
  const isFirstStep = await isFirstEmail(organizationId, shadowRecipientId);
  const renderArgs: RenderArgs = {
    sendId,
    recipientId: shadowRecipientId,
    recipientEmail: input.recipientEmail,
    organizationId,
    fromName,
    signatureHtml: outreachSeq.personaSignatureHtml ?? null,
    subjectTemplate: input.subjectTemplate,
    bodyTemplate: input.bodyTemplate,
    textBodyTemplate: input.textBodyTemplate,
    vars,
    isFirstStep,
  };
  const rendered = renderColdEmail(renderArgs);
  const fromHeader = formatFrom(fromName, allocated.sender.fromEmail);
  const replyTo = buildReplyTo({
    sendId,
    configured: outreachSeq.personaReplyTo ?? allocated.sender.replyToEmail ?? null,
    fromEmail: allocated.sender.fromEmail,
  });

  let claim;
  let shadowStepId = "";
  try {
    claim = await claimEmails(
      organizationId,
      [{ stepKey, to: input.recipientEmail, recipientId: sendId }],
      async (tx) => {
        const there = await tx.outreachRecipient.findFirst({
          where: {
            id: input.outreachRecipientId,
            organizationId,
            status: "ACTIVE",
            currentStep: input.stepOrder,
            sequence: { status: "RUNNING", deletedAt: null },
          },
          select: { id: true },
        });
        if (!there || (await hasUnreadReply(tx, organizationId, input.recipientEmail))) throw new StepGoneError();
        // Each send gets a step at the next order: templates differ.
        const last = await tx.coldSequenceStep.findFirst({
          where: { sequenceId: shadowSeqId },
          orderBy: { order: "desc" },
        });
        const step = await tx.coldSequenceStep.create({
          data: {
            sequenceId: shadowSeqId,
            order: last ? last.order + 1 : 0,
            waitDays: 0,
            subjectTemplate: input.subjectTemplate,
            bodyTemplate: input.bodyTemplate,
            textBodyTemplate: input.textBodyTemplate,
            useAiOpener: input.useAiOpener,
            threadWithPrev: false,
          },
        });
        shadowStepId = step.id;
        await tx.coldSend.create({
          data: {
            id: sendId,
            sequenceId: shadowSeqId,
            recipientId: shadowRecipientId,
            stepId: step.id,
            organizationId,
            senderId: allocated.sender.id,
            email: input.recipientEmail,
            subject: rendered.subject,
            bodyHtml: rendered.html,
            status: "QUEUED",
          },
        });
      },
    );
  } catch (err) {
    if (err instanceof StepGoneError) return { kind: "gone" };
    return onQuotaError(err);
  }
  if (claim.suppressed.length) return { kind: "suppressed" };
  if (claim.taken.length) {
    const other = await findEmailAttempt(organizationId, stepKey);
    return { kind: "taken", state: claim.taken[0].state, coldSendId: other?.recipientId ?? null };
  }
  const { attemptId } = claim.won[0];
  const row = { id: sendId, organizationId };

  // Lint. Gives the claim back.
  const lint = lintColdEmail({
    subject: rendered.subject,
    html: rendered.html,
    isFirstStep,
  });
  if (lint.shouldBlock) {
    await settleEmail(attemptId, { kind: "refused", retry: false }, async (tx) => {
      await tx.coldSend.updateMany({
        where: row,
        data: {
          status: "SKIPPED",
          skipReason: `spam_lint:${lint.score}:${lint.issues.map((i) => i.code).join(",")}`,
        },
      });
    });
    // Harmless without this person's own data: stop only them.
    const withoutData = lintColdEmail({ ...renderColdEmail({ ...renderArgs, vars: {} }), isFirstStep });
    if (withoutData.shouldBlock) return { kind: "pause", action: "WORK_PAUSED_SPAM_CHECK" };
    return (await onlySpamStops(organizationId, shadowSeqId, outreachSeq.updatedAt))
      ? { kind: "pause", action: "WORK_PAUSED_SPAM_CHECK", stop: true }
      : { kind: "refused", retry: "never", error: "spam_check" };
  }

  // Send
  // From here it may go out.
  reached.unspent = undefined;
  let outcome: Outcome;
  let failure: unknown;
  try {
    const out = await sendResendEmail({
      from: fromHeader,
      to: input.recipientEmail,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      reply_to: replyTo,
      headers: rendered.headers,
      tags: [
        { name: "callora_kind", value: "outreach" },
        { name: "callora_outreach_recipient", value: input.outreachRecipientId },
      ],
    });
    outcome = { kind: "sent", vendorId: out.id };
  } catch (err) {
    failure = err;
    outcome = outcomeOf(err);
    noteResendFailure(err);
  }

  await settleEmail(attemptId, outcome, async (tx) => {
    if (outcome.kind === "sent") {
      await tx.coldSend.updateMany({
        where: row,
        data: { status: "SENT", sentAt: new Date(), providerMessageId: outcome.vendorId, threadId: outcome.vendorId },
      });
      await tx.outreachSequence.updateMany({
        where: { id: input.outreachSequenceId, organizationId },
        data: { totalSent: { increment: 1 } },
      });
    } else if (outcome.kind === "unknown") {
      await tx.coldSend.updateMany({ where: row, data: { status: "UNKNOWN", errorMessage: "result_unknown" } });
    } else if (outcome.retry) {
      // Nothing went out, so nothing stays. The send first: it points at the step.
      await tx.coldSend.deleteMany({ where: row });
      await tx.coldSequenceStep.deleteMany({ where: { id: shadowStepId, sequenceId: shadowSeqId } });
    } else {
      await tx.coldSend.updateMany({
        where: row,
        data: {
          status: "FAILED",
          failedAt: new Date(),
          errorMessage: failure instanceof ResendError ? `resend_${failure.status}` : "send_failed",
        },
      });
    }
  });

  if (outcome.kind !== "sent") {
    // Name, code and place only: a vendor's text can quote the address.
    reportError("job", "notification-service", failure);
    logger.warn({ recipientId: input.outreachRecipientId, outcome: outcome.kind }, "[outreach] email not confirmed as sent");
    if (outcome.kind === "refused") {
      reached.unspent = cap;
      if (ownDomainRefused(failure, allocated.domain, organizationId)) {
        return { kind: "pause", action: "WORK_PAUSED_SENDER_DOMAIN" };
      }
      return { kind: "refused", retry: outcome.retry ? "later" : "never", error: "vendor_refused" };
    }
  }

  await recordSenderUse(allocated.sender.id);
  if (outcome.kind === "unknown") return { kind: "unknown" };
  reportColdEmailSend(organizationId).catch(() => {});
  return { kind: "sent", coldSendId: sendId };
}
