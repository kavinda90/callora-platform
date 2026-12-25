/**
 * Cold-send worker.
 *
 * Processes a single (recipient, step) job:
 *   1. Re-check guards: sequence/recipient state, suppression, window.
 *   2. Allocate a sender from the pool (sticky to recipient if possible).
 *   3. Render subject/body via coldEmailRender (merge tags + tracking +
 *      unsubscribe footer).
 *   4. Charge meterAndCharge('EMAIL', 1) — quota gate.
 *   5. Call sendResendEmail; on success record SENT, on bounce/error record
 *      FAILED/SKIPPED.
 *   6. Advance recipient.currentStep + nextSendAt for the next step (or
 *      mark COMPLETED if no more steps).
 *   7. Increment sender + domain daily counters via senderPool.recordSenderUse.
 *
 * Failures inside Resend (4xx/5xx) bubble up so BullMQ retries (3 attempts,
 * exponential backoff). Idempotency: ColdSend rows are written BEFORE Resend
 * is called, so retries only ever look up an existing row by (recipientId,
 * stepId, status=QUEUED) and update it in place.
 */

import type { Job } from "bullmq";
import {
  prisma,
  meterAndCharge,
  isOrgBlocked,
  QuotaExceededError,
  logger,
} from "@callora/shared";
import { allocateSender, recordSenderUse } from "../lib/senderPool.js";
import {
  renderColdEmail,
  type RenderArgs,
} from "../lib/coldEmailRender.js";
import { isWithinWindow, nextWindowStart } from "../lib/coldEmailWindow.js";
import { sendResendEmail, ResendError } from "../lib/resendClient.js";
import { isSuppressed } from "../lib/email.js";
import { buildReplyTo } from "../lib/replyToken.js";
import { generateOpener } from "../lib/coldEmailAi.js";
import { lintColdEmail } from "../lib/spamLinter.js";
import {
  assertColdEmailSpendCap,
  reportColdEmailSend,
} from "../lib/coldEmailBilling.js";
import { formatFrom } from "../lib/senderAddress.js";
import { pauseColdSequence } from "../lib/pauseBlockedOrgs.js";
import { coldSendingEnabled, COLD_EMAIL_OFF_ACTION } from "../lib/coldSending.js";

interface ColdSendJob {
  recipientId: string;
  sequenceId: string;
  organizationId: string;
  stepId: string;
}

async function deferRecipient(
  recipientId: string,
  nextSendAt: Date | null,
  reason: string,
): Promise<void> {
  await prisma.coldRecipient.update({
    where: { id: recipientId },
    data: { nextSendAt },
  });
  logger.info({ recipientId, reason, nextSendAt }, "[cold-send] deferred");
}

export async function coldSendDispatch(job: Job<ColdSendJob>): Promise<void> {
  const { recipientId, sequenceId, organizationId, stepId } = job.data;

  const recipient = await prisma.coldRecipient.findUnique({
    where: { id: recipientId },
    include: { sequence: true },
  });
  if (!recipient) return;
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
    await pauseColdSequence(organizationId, sequenceId);
    return;
  }

  // Cold email off: a job queued before sends and stores nothing (CAL-126).
  if (!coldSendingEnabled()) {
    await pauseColdSequence(organizationId, sequenceId, COLD_EMAIL_OFF_ACTION);
    return;
  }

  const seq = recipient.sequence;
  if (!seq || seq.deletedAt) return;
  if (seq.status !== "RUNNING") {
    // Push out 5 minutes; tick will retry once sequence resumes.
    await deferRecipient(
      recipientId,
      new Date(Date.now() + 5 * 60_000),
      `seq_status:${seq.status}`,
    );
    return;
  }

  const step = await prisma.coldSequenceStep.findUnique({
    where: { id: stepId },
  });
  if (!step) {
    logger.warn({ stepId, recipientId }, "[cold-send] step missing");
    return;
  }
  // Queued late by a tick that read the recipient before the last send: that
  // step has gone out already (CAL-124).
  if (step.order !== recipient.currentStep) {
    logger.info({ stepId, recipientId }, "[cold-send] not the current step — skip");
    return;
  }

  // Late suppression check (could have been added between tick and dispatch).
  const sup = await isSuppressed(recipient.email, organizationId);
  if (sup.suppressed) {
    await prisma.coldSend.create({
      data: {
        sequenceId: seq.id,
        recipientId: recipient.id,
        stepId: step.id,
        organizationId,
        email: recipient.email,
        subject: "",
        bodyHtml: "",
        status: "SKIPPED",
        skipReason: `suppressed:${sup.reason ?? "unknown"}`,
      },
    });
    await prisma.coldRecipient.update({
      where: { id: recipient.id },
      data: { status: "UNSUBSCRIBED", nextSendAt: null },
    });
    return;
  }

  // Window re-check.
  const now = new Date();
  if (!isWithinWindow(now, seq, null)) {
    const next = nextWindowStart(now, seq, null);
    await deferRecipient(recipientId, next, "out_of_window");
    return;
  }

  // Sender allocation (sticky; prefer tenant-owned domains).
  const allocated = await allocateSender(recipient.assignedSenderId, organizationId);
  if (!allocated) {
    // No sender capacity right now — defer 30 minutes.
    await deferRecipient(
      recipientId,
      new Date(Date.now() + 30 * 60_000),
      "no_sender_capacity",
    );
    return;
  }

  // Spend-cap gate (Wave D). Reserves COLD_EMAIL_COST_CENTS BEFORE the
  // Resend call. On cap violation we mark the send SKIPPED + pause the
  // sequence so the operator/tenant can decide whether to raise the cap.
  const cap = await assertColdEmailSpendCap(organizationId);
  if (!cap.ok) {
    await prisma.coldSend.create({
      data: {
        sequenceId: seq.id,
        recipientId: recipient.id,
        stepId: step.id,
        organizationId,
        email: recipient.email,
        subject: "",
        bodyHtml: "",
        status: "SKIPPED",
        skipReason: `spend_cap:${cap.scope ?? "unknown"}`,
      },
    });
    await prisma.coldSequence.update({
      where: { id: seq.id },
      data: { status: "PAUSED" },
    });
    return;
  }

  // Quota gate (Wave A models cold sends as EMAIL just like marketing).
  try {
    await meterAndCharge(organizationId, "EMAIL", 1);
  } catch (err) {
    if (err instanceof QuotaExceededError || (err as { name?: string })?.name === "QuotaExceededError") {
      // Blocked since the check above: keep the recipient at this step (CAL-124).
      if ((err as { blocked?: boolean }).blocked) {
        await pauseColdSequence(organizationId, seq.id);
        return;
      }
      await prisma.coldSend.create({
        data: {
          sequenceId: seq.id,
          recipientId: recipient.id,
          stepId: step.id,
          organizationId,
          email: recipient.email,
          subject: "",
          bodyHtml: "",
          status: "SKIPPED",
          skipReason: "quota_exceeded",
        },
      });
      // Pause the sequence — it'll resume after the next billing period or
      // an explicit POST /resume from the tenant.
      await prisma.coldSequence.update({
        where: { id: seq.id },
        data: { status: "PAUSED" },
      });
      return;
    }
    throw err;
  }

  // Insert ColdSend row in QUEUED, then render + send.
  const send = await prisma.coldSend.create({
    data: {
      sequenceId: seq.id,
      recipientId: recipient.id,
      stepId: step.id,
      organizationId,
      senderId: allocated.sender.id,
      email: recipient.email,
      subject: "",
      bodyHtml: "",
      status: "QUEUED",
    },
  });

  const isFirstStep = step.order === 0;
  const baseVars = (recipient.vars as Record<string, unknown>) ?? {};

  // AI opener — only when the step opted in. Cached on recipient.vars so a
  // retry / second step with useAiOpener doesn't re-charge tokens.
  let vars = baseVars;
  if (step.useAiOpener) {
    let aiOpener = baseVars.aiOpener as string | undefined;
    if (!aiOpener) {
      aiOpener = await generateOpener(
        { recipientEmail: recipient.email, vars: baseVars },
        organizationId,
      );
      if (aiOpener) {
        vars = { ...baseVars, aiOpener };
        await prisma.coldRecipient.update({
          where: { id: recipient.id },
          data: { vars: vars as never },
        });
      }
    } else {
      vars = baseVars;
    }
  }

  const renderArgs: RenderArgs = {
    sendId: send.id,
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

  // Spam linter — pre-Resend abort for high-risk content.
  const lint = lintColdEmail({
    subject: rendered.subject,
    html: rendered.html,
    isFirstStep,
  });
  if (lint.shouldBlock) {
    await prisma.coldSend.update({
      where: { id: send.id },
      data: {
        status: "SKIPPED",
        skipReason: `spam_lint:${lint.score}:${lint.issues.map((i) => i.code).join(",")}`,
        subject: rendered.subject,
        bodyHtml: rendered.html,
      },
    });
    // Hard stop — pause sequence so the tenant sees + edits before more sends.
    await prisma.coldSequence.update({
      where: { id: seq.id },
      data: { status: "PAUSED" },
    });
    return;
  }

  // For step 1+ in same thread, set In-Reply-To to the first send's
  // providerMessageId.
  let inReplyTo: string | undefined;
  let references: string | undefined;
  if (!isFirstStep && step.threadWithPrev) {
    const firstSend = await prisma.coldSend.findFirst({
      where: { recipientId: recipient.id, stepId: { not: step.id } },
      orderBy: { createdAt: "asc" },
      select: { providerMessageId: true },
    });
    if (firstSend?.providerMessageId) {
      // Resend's message id surfaces as the RFC Message-ID for threading.
      inReplyTo = `<${firstSend.providerMessageId}@resend.dev>`;
      references = inReplyTo;
    }
  }

  let providerMessageId: string | null = null;
  let errorMessage: string | null = null;

  try {
    const fromHeader = formatFrom(seq.personaFromName, allocated.sender.fromEmail);
    const replyTo = buildReplyTo({
      sendId: send.id,
      configured: seq.personaReplyTo ?? allocated.sender.replyToEmail ?? null,
      fromEmail: allocated.sender.fromEmail,
    });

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
    providerMessageId = out.id;
  } catch (err) {
    if (err instanceof ResendError) {
      errorMessage = `resend_${err.status}:${typeof err.message === "string" ? err.message : "send_failed"}`;
    } else {
      errorMessage = (err as Error)?.message ?? "send_failed";
    }
  }

  // Persist outcome on the row we already created.
  await prisma.coldSend.update({
    where: { id: send.id },
    data: errorMessage
      ? {
          status: "FAILED",
          failedAt: new Date(),
          errorMessage,
          subject: rendered.subject,
          bodyHtml: rendered.html,
        }
      : {
          status: "SENT",
          sentAt: new Date(),
          providerMessageId,
          threadId: providerMessageId,
          subject: rendered.subject,
          bodyHtml: rendered.html,
        },
  });

  if (errorMessage) {
    // Failed sends: don't advance step, don't increment counters; let BullMQ
    // retry. After max attempts the row stays as FAILED.
    throw new Error(errorMessage);
  }

  // Counters + bookkeeping.
  await recordSenderUse(allocated.sender.id);
  await prisma.coldSequence.update({
    where: { id: seq.id },
    data: { totalSent: { increment: 1 } },
  });

  // Wave D — report metered usage to Stripe for overage billing. Fire-and-
  // forget; failures are logged but don't fail the send.
  reportColdEmailSend(organizationId).catch(() => {});

  // Advance to next step. If no more steps, mark COMPLETED.
  const nextStep = await prisma.coldSequenceStep.findFirst({
    where: { sequenceId: seq.id, order: { gt: step.order } },
    orderBy: { order: "asc" },
  });
  if (!nextStep) {
    await prisma.coldRecipient.update({
      where: { id: recipient.id },
      data: {
        status: "COMPLETED",
        currentStep: step.order + 1,
        nextSendAt: null,
        assignedSenderId: allocated.sender.id,
        threadId: providerMessageId,
      },
    });
    return;
  }

  const nextSendAt = new Date(
    Date.now() + nextStep.waitDays * 24 * 60 * 60 * 1000,
  );
  await prisma.coldRecipient.update({
    where: { id: recipient.id },
    data: {
      currentStep: nextStep.order,
      nextSendAt,
      assignedSenderId: allocated.sender.id,
      threadId: providerMessageId,
    },
  });
}
