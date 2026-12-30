/**
 * Cold-send worker.
 *
 * Processes a single (recipient, step) job:
 *   1. Re-check guards: sequence/recipient state, suppression, window.
 *   2. Look at the step's claim: a step that may have gone out is never sent
 *      again (CAL-169, lib/emailClaim.ts).
 *   3. Allocate a sender, check the spend cap, render.
 *   4. In one transaction: claim, EMAIL unit and the ColdSend row in QUEUED.
 *   5. Spam lint, then send through Resend.
 *   6. In one transaction: the result, and what it means for the recipient —
 *      next step or COMPLETED; held after an unclear answer or a refusal for
 *      good; tried again later after a certain non-send.
 *   7. Count the send against the sender's and domain's daily limits.
 *
 * The job runs once. The database row says what is due, and the tick queues
 * again, so a lost or doubled job does no harm.
 */

import type { Job } from "bullmq";
import {
  type Prisma,
  prisma,
  isOrgBlocked,
  logger,
  reportError,
} from "@callora/shared";
import { allocateSender, recordSenderUse } from "../lib/senderPool.js";
import {
  renderColdEmail,
  type RenderArgs,
} from "../lib/coldEmailRender.js";
import { isFirstEmail } from "../lib/firstEmail.js";
import { hasUnreadReply } from "../lib/unreadReply.js";
import { isWithinWindow, nextWindowStart } from "../lib/coldEmailWindow.js";
import { sendResendEmail, ResendError } from "../lib/resendClient.js";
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
import { pauseColdSequence } from "../lib/pauseBlockedOrgs.js";
import { coldSendingEnabled, COLD_EMAIL_OFF_ACTION } from "../lib/coldSending.js";
import {
  assertEmailQuota,
  claimEmails,
  coldStepKey,
  findEmailAttempt,
  newSendId,
  outcomeOf,
  settleEmail,
  StepGoneError,
  CLAIMED_RECHECK_MS,
  RETRY_AFTER_MS,
  type AttemptState,
  type Outcome,
  type Tx,
} from "../lib/emailClaim.js";

interface ColdSendJob {
  recipientId: string;
  sequenceId: string;
  organizationId: string;
  stepId: string;
}

/** The recipient at the step this job read. Writes lose to a reply or an opt-out. */
interface AtStep {
  id: string;
  organizationId: string;
  sequenceId: string;
  stepId: string;
  order: number;
  email: string;
}

const stillThere = (r: AtStep) => ({
  id: r.id,
  organizationId: r.organizationId,
  status: "ACTIVE" as const,
  currentStep: r.order,
});

async function deferRecipient(
  recipient: { id: string; organizationId: string },
  nextSendAt: Date | null,
  reason: string,
): Promise<void> {
  await prisma.coldRecipient.updateMany({
    where: { id: recipient.id, organizationId: recipient.organizationId, status: "ACTIVE" },
    data: { nextSendAt },
  });
  logger.info({ recipientId: recipient.id, reason, nextSendAt }, "[cold-send] deferred");
}

/**
 * May have gone out: no next date and no later step. The recipient stays ACTIVE,
 * so replies and opt-outs still work.
 */
async function hold(at: AtStep, sendId: string | null): Promise<void> {
  if (sendId) {
    await prisma.coldSend.updateMany({
      where: { id: sendId, organizationId: at.organizationId, status: "QUEUED" },
      data: { status: "UNKNOWN" },
    });
  }
  await prisma.coldRecipient.updateMany({ where: stillThere(at), data: { nextSendAt: null } });
  logger.info({ recipientId: at.id }, "[cold-send] held");
}

/** The step has gone out: next step, or COMPLETED. */
async function moveOn(
  db: Tx,
  at: AtStep,
  send: { senderId: string | null; providerMessageId: string | null },
): Promise<void> {
  const next = await db.coldSequenceStep.findFirst({
    where: { sequenceId: at.sequenceId, order: { gt: at.order } },
    orderBy: { order: "asc" },
  });
  await db.coldRecipient.updateMany({
    where: stillThere(at),
    data: {
      ...(next
        ? { currentStep: next.order, nextSendAt: new Date(Date.now() + next.waitDays * 24 * 60 * 60 * 1000) }
        : { status: "COMPLETED" as const, currentStep: at.order + 1, nextSendAt: null }),
      assignedSenderId: send.senderId,
      threadId: send.providerMessageId,
    },
  });
}

/** Another job, or an earlier run, has claimed this step. */
async function alreadyClaimed(at: AtStep, state: AttemptState, sendId: string | null): Promise<void> {
  if (state === "CLAIMED") {
    await deferRecipient(at, new Date(Date.now() + CLAIMED_RECHECK_MS), "claimed");
    return;
  }
  if (state === "ACCEPTED") {
    const send = await prisma.coldSend.findFirst({
      where: { id: sendId ?? "", organizationId: at.organizationId },
      select: { senderId: true, providerMessageId: true },
    });
    await moveOn(prisma, at, send ?? { senderId: null, providerMessageId: null });
    return;
  }
  await hold(at, sendId);
}

async function recordSkip(at: AtStep, skipReason: string): Promise<void> {
  await prisma.coldSend.create({
    data: {
      sequenceId: at.sequenceId,
      recipientId: at.id,
      stepId: at.stepId,
      organizationId: at.organizationId,
      email: at.email,
      subject: "",
      bodyHtml: "",
      status: "SKIPPED",
      skipReason,
    },
  });
}

async function unsubscribe(at: AtStep, reason: string): Promise<void> {
  await recordSkip(at, `suppressed:${reason}`);
  await prisma.coldRecipient.updateMany({
    where: { id: at.id, organizationId: at.organizationId },
    data: { status: "UNSUBSCRIBED", nextSendAt: null },
  });
}

async function onQuotaError(err: unknown, at: AtStep): Promise<void> {
  if ((err as { name?: string })?.name !== "QuotaExceededError") throw err;
  // Blocked since the check above: keep the recipient at this step (CAL-124).
  if ((err as { blocked?: boolean }).blocked) {
    await pauseColdSequence(at.organizationId, at.sequenceId);
    return;
  }
  await recordSkip(at, "quota_exceeded");
  // Pause the sequence — it'll resume after the next billing period or
  // an explicit POST /resume from the tenant.
  await pauseColdSequence(at.organizationId, at.sequenceId, "WORK_PAUSED_EMAIL_QUOTA");
}

interface Reached {
  at?: AtStep;
  /** Reserved for an email that certainly hasn't gone out: given back at the end (CAL-188). */
  unspent?: CapResult;
}

export async function coldSendDispatch(job: Job<ColdSendJob>): Promise<void> {
  const reached: Reached = {};
  try {
    await dispatchStep(job, reached);
  } catch (err) {
    // Without a later date the tick would run it, and pay for it, every minute.
    // Someone who has moved on or is held keeps what they have.
    if (reached.at) {
      await prisma.coldRecipient.updateMany({
        where: { ...stillThere(reached.at), nextSendAt: { not: null } },
        data: { nextSendAt: new Date(Date.now() + RETRY_AFTER_MS) },
      });
    }
    throw err;
  } finally {
    if (reached.unspent) await releaseColdEmailSpend(job.data.organizationId, reached.unspent);
  }
}

async function dispatchStep(job: Job<ColdSendJob>, reached: Reached): Promise<void> {
  const { recipientId, stepId } = job.data;

  const recipient = await prisma.coldRecipient.findUnique({
    where: { id: recipientId },
    include: { sequence: true },
  });
  // The organisation is the recipient's own; a job that names another does nothing.
  if (!recipient || recipient.organizationId !== job.data.organizationId) return;
  const { organizationId } = recipient;
  if (recipient.status !== "ACTIVE") {
    logger.info(
      { recipientId, status: recipient.status },
      "[cold-send] not ACTIVE — skip",
    );
    return;
  }

  // Organisation blocked or being deleted: store no address either (CAL-070,
  // CAL-124). Pause the sequence, or its overdue recipients fill every tick's
  // batch and nobody else's cold email goes out.
  if (await isOrgBlocked(organizationId)) {
    await pauseColdSequence(organizationId, recipient.sequenceId);
    return;
  }

  // Cold email off: a job queued before sends and stores nothing (CAL-126).
  if (!coldSendingEnabled()) {
    await pauseColdSequence(organizationId, recipient.sequenceId, COLD_EMAIL_OFF_ACTION);
    return;
  }

  const seq = recipient.sequence;
  if (!seq || seq.deletedAt) return;
  if (seq.status !== "RUNNING") {
    // Push out 5 minutes; tick will retry once sequence resumes.
    await deferRecipient(
      recipient,
      new Date(Date.now() + 5 * 60_000),
      `seq_status:${seq.status}`,
    );
    return;
  }

  const step = await prisma.coldSequenceStep.findUnique({
    where: { id: stepId },
  });
  if (!step || step.sequenceId !== recipient.sequenceId) {
    logger.warn({ stepId, recipientId }, "[cold-send] step missing");
    return;
  }
  // Queued late by a tick that read the recipient before the last send: that
  // step has gone out already (CAL-124).
  if (step.order !== recipient.currentStep) {
    logger.info({ stepId, recipientId }, "[cold-send] not the current step — skip");
    return;
  }

  const at: AtStep = {
    id: recipient.id,
    organizationId,
    sequenceId: recipient.sequenceId,
    stepId: step.id,
    order: step.order,
    email: recipient.email,
  };
  reached.at = at;

  // Late suppression check (could have been added between tick and dispatch).
  const sup = await isSuppressed(recipient.email, organizationId);
  if (sup.suppressed) {
    await unsubscribe(at, sup.reason ?? "unknown");
    return;
  }

  // They replied, and we can't read it yet: it may ask us to stop (CAL-031).
  if (await hasUnreadReply(prisma, organizationId, recipient.email)) {
    await deferRecipient(recipient, new Date(Date.now() + RETRY_AFTER_MS), "unread_reply");
    return;
  }

  // Window re-check.
  const now = new Date();
  if (!isWithinWindow(now, seq, null)) {
    const next = nextWindowStart(now, seq, null);
    await deferRecipient(recipient, next, "out_of_window");
    return;
  }

  // Before anything is reserved or generated, so that a repeated job costs nothing.
  const stepKey = coldStepKey(recipient.id, step.order);
  const attempt = await findEmailAttempt(organizationId, stepKey);
  if (attempt && attempt.state !== "RELEASED") {
    await alreadyClaimed(at, attempt.state, attempt.recipientId);
    return;
  }
  // A row for this step that isn't a skip: sent before there were claims, or
  // refused for good. A send that certainly didn't go out leaves none.
  const earlier = await prisma.coldSend.findFirst({
    where: { recipientId: recipient.id, stepId: step.id, organizationId, status: { not: "SKIPPED" } },
    select: { id: true },
  });
  if (earlier) {
    await hold(at, earlier.id);
    return;
  }

  // Resend refuses everything we send: don't reserve or pay for anything (CAL-188).
  if (resendPaused()) {
    await deferRecipient(recipient, new Date(Date.now() + RETRY_AFTER_MS), "resend_paused");
    return;
  }

  // Sender allocation (sticky; prefer tenant-owned domains).
  const allocated = await allocateSender(recipient.assignedSenderId, organizationId);
  if (!allocated) {
    // For up to 30 days, so not again and again: they would hold up other customers' people.
    if (await nothingLeftToSendFrom(organizationId)) {
      await pauseColdSequence(organizationId, seq.id, "WORK_PAUSED_POOL_CLOSED");
      return;
    }
    // No sender capacity right now — defer 30 minutes.
    await deferRecipient(
      recipient,
      new Date(Date.now() + 30 * 60_000),
      "no_sender_capacity",
    );
    return;
  }

  // No spend cap reserved and no tokens for an email the plan has no room for.
  try {
    await assertEmailQuota(organizationId);
  } catch (err) {
    await onQuotaError(err, at);
    return;
  }

  // Spend-cap gate (Wave D). Reserves COLD_EMAIL_COST_CENTS BEFORE the
  // Resend call. On cap violation we mark the send SKIPPED + pause the
  // sequence so the operator/tenant can decide whether to raise the cap.
  const cap = await assertColdEmailSpendCap(organizationId).catch(() => null);
  if (!cap) {
    await deferRecipient(recipient, new Date(Date.now() + RETRY_AFTER_MS), "spend_cap_check_failed");
    return;
  }
  if (!cap.ok) {
    await recordSkip(at, `spend_cap:${cap.scope ?? "unknown"}`);
    await pauseColdSequence(organizationId, seq.id, "WORK_PAUSED_SPEND_CAP");
    return;
  }

  reached.unspent = cap;

  // `threadId` is set by an email that went out. Its row goes when its step is deleted.
  const isFirstStep = !recipient.threadId && (await isFirstEmail(organizationId, recipient.id));
  let vars = (recipient.vars as Record<string, unknown>) ?? {};

  // AI opener — only when the step opted in. Cached on recipient.vars so a
  // retry / second step with useAiOpener doesn't re-charge tokens. An empty one
  // is kept too.
  if (step.useAiOpener && vars.aiOpener === undefined) {
    const aiOpener = await generateOpener(
      { recipientEmail: recipient.email, vars },
      organizationId,
    );
    if (aiOpener !== null) {
      vars = { ...vars, aiOpener };
      await prisma.coldRecipient.updateMany({
        where: { id: recipient.id, organizationId },
        data: { vars: vars as Prisma.InputJsonValue },
      });
    }
  }

  // Everything that can fail is done before the claim.
  const sendId = newSendId();
  const renderArgs: RenderArgs = {
    sendId,
    recipientId: recipient.id,
    recipientEmail: recipient.email,
    organizationId,
    fromName: seq.personaFromName,
    signatureHtml: seq.personaSignatureHtml,
    subjectTemplate: step.subjectTemplate,
    bodyTemplate: step.bodyTemplate,
    textBodyTemplate: step.textBodyTemplate,
    vars,
    isFirstStep,
  };
  const rendered = renderColdEmail(renderArgs);
  const fromHeader = formatFrom(seq.personaFromName, allocated.sender.fromEmail);
  const replyTo = buildReplyTo({
    sendId,
    configured: seq.personaReplyTo ?? allocated.sender.replyToEmail ?? null,
    fromEmail: allocated.sender.fromEmail,
  });

  // For step 1+ in same thread, set In-Reply-To to the first send's
  // providerMessageId.
  let inReplyTo: string | undefined;
  let references: string | undefined;
  if (!isFirstStep && step.threadWithPrev) {
    const firstSend = await prisma.coldSend.findFirst({
      where: { recipientId: recipient.id, organizationId, stepId: { not: step.id }, providerMessageId: { not: null } },
      orderBy: { createdAt: "asc" },
      select: { providerMessageId: true },
    });
    if (firstSend?.providerMessageId) {
      // Resend's message id surfaces as the RFC Message-ID for threading.
      inReplyTo = `<${firstSend.providerMessageId}@resend.dev>`;
      references = inReplyTo;
    }
  }

  let claim;
  try {
    claim = await claimEmails(
      organizationId,
      [{ stepKey, to: recipient.email, recipientId: sendId }],
      async (tx) => {
        const there = await tx.coldRecipient.findFirst({
          where: { ...stillThere(at), sequence: { status: "RUNNING", deletedAt: null } },
          select: { id: true },
        });
        if (!there || (await hasUnreadReply(tx, organizationId, recipient.email))) throw new StepGoneError();
        await tx.coldSend.create({
          data: {
            id: sendId,
            sequenceId: seq.id,
            recipientId: recipient.id,
            stepId: step.id,
            organizationId,
            senderId: allocated.sender.id,
            email: recipient.email,
            subject: rendered.subject,
            bodyHtml: rendered.html,
            status: "QUEUED",
          },
        });
      },
    );
  } catch (err) {
    if (err instanceof StepGoneError) {
      logger.info({ recipientId }, "[cold-send] recipient or sequence changed; not emailed");
      return;
    }
    await onQuotaError(err, at);
    return;
  }
  if (claim.suppressed.length) {
    await unsubscribe(at, claim.suppressed[0].reason);
    return;
  }
  if (claim.taken.length) {
    const other = await findEmailAttempt(organizationId, stepKey);
    await alreadyClaimed(at, claim.taken[0].state, other?.recipientId ?? null);
    return;
  }
  const { attemptId } = claim.won[0];
  const row = { id: sendId, organizationId };

  // Spam linter — pre-Resend abort for high-risk content. Gives the claim back.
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
    // Harmless without this person's own data: stop only them, or they would
    // stop everyone else again after each resume.
    if (!lintColdEmail({ ...renderColdEmail({ ...renderArgs, vars: {} }), isFirstStep }).shouldBlock) {
      await prisma.coldRecipient.updateMany({
        where: stillThere(at),
        data: { status: "SKIPPED", nextSendAt: null },
      });
      if (await onlySpamStops(organizationId, seq.id, seq.updatedAt)) {
        await pauseColdSequence(organizationId, seq.id, "WORK_PAUSED_SPAM_CHECK");
      }
      return;
    }
    // Hard stop — pause sequence so the tenant sees + edits before more sends.
    await pauseColdSequence(organizationId, seq.id, "WORK_PAUSED_SPAM_CHECK");
    return;
  }

  // From here it may go out.
  reached.unspent = undefined;
  let outcome: Outcome;
  let failure: unknown;
  try {
    const out = await sendResendEmail({
      from: fromHeader,
      to: recipient.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      reply_to: replyTo,
      headers: rendered.headers,
      in_reply_to: inReplyTo,
      references,
      tags: [
        { name: "callora_kind", value: "cold" },
        { name: "callora_seq", value: seq.id },
        { name: "callora_step", value: String(step.order) },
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
      // The person before the sequence, like the events and replies, or they can deadlock.
      await moveOn(tx, at, { senderId: allocated.sender.id, providerMessageId: outcome.vendorId });
      await tx.coldSequence.updateMany({
        where: { id: seq.id, organizationId },
        data: { totalSent: { increment: 1 } },
      });
    } else if (outcome.kind === "refused" && outcome.retry) {
      await tx.coldSend.deleteMany({ where: row });
      await tx.coldRecipient.updateMany({
        where: stillThere(at),
        data: { nextSendAt: new Date(Date.now() + RETRY_AFTER_MS) },
      });
    } else {
      await tx.coldSend.updateMany({
        where: row,
        data:
          outcome.kind === "unknown"
            ? { status: "UNKNOWN", errorMessage: "result_unknown" }
            : {
                status: "FAILED",
                failedAt: new Date(),
                errorMessage: failure instanceof ResendError ? `resend_${failure.status}` : "send_failed",
              },
      });
      await tx.coldRecipient.updateMany({ where: stillThere(at), data: { nextSendAt: null } });
    }
  });

  if (outcome.kind !== "sent") {
    // Name, code and place only: a vendor's text can quote the address.
    reportError("job", "notification-service", failure);
    logger.warn({ recipientId, outcome: outcome.kind }, "[cold-send] not confirmed as sent");
    if (outcome.kind === "refused") {
      reached.unspent = cap;
      if (ownDomainRefused(failure, allocated.domain, organizationId)) {
        await pauseColdSequence(organizationId, seq.id, "WORK_PAUSED_SENDER_DOMAIN");
      }
      return;
    }
  }

  // Maybe sent counts against the mailbox's daily limit too.
  await recordSenderUse(allocated.sender.id);

  // Wave D — report metered usage to Stripe for overage billing. Fire-and-
  // forget; failures are logged but don't fail the send. Not for an email we
  // can't confirm (CAL-169).
  if (outcome.kind === "sent") reportColdEmailSend(organizationId).catch(() => {});
}
