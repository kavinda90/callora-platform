/**
 * Ad-hoc cold-send helper for the outreach orchestrator — Wave D.
 *
 * Bypasses the ColdSequence / ColdRecipient state machine: takes a fully
 * resolved (recipient, step) and runs the same render + lint + spend-cap +
 * Resend dispatch path as `coldSendDispatch`. Returns the resulting
 * ColdSend.id for bookkeeping by the outreach orchestrator.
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
  prisma,
  meterAndCharge,
  QuotaExceededError,
} from "@callora/shared";
import { allocateSender, recordSenderUse } from "../lib/senderPool.js";
import {
  renderColdEmail,
  type RenderArgs,
} from "../lib/coldEmailRender.js";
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
import { coldSendingEnabled } from "../lib/coldSending.js";

const SHADOW_NAME = "__outreach_shadow__";

async function ensureShadowSequence(
  outreachSequenceId: string,
  organizationId: string,
  fromName: string,
): Promise<string> {
  // Pick id deterministically so re-creation is a no-op via upsert.
  const id = `osh_${outreachSequenceId}`;
  const existing = await prisma.coldSequence.findUnique({ where: { id } });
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

async function ensureShadowStep(
  shadowSequenceId: string,
  step: {
    subjectTemplate: string;
    bodyTemplate: string;
    textBodyTemplate: string | null;
    useAiOpener: boolean;
  },
): Promise<string> {
  // Each call creates a step at the next order — we don't share between
  // outreach steps because templates differ. Cheap (one row per send), but
  // bounded by sequence size so total volume is fine.
  const last = await prisma.coldSequenceStep.findFirst({
    where: { sequenceId: shadowSequenceId },
    orderBy: { order: "desc" },
  });
  const order = last ? last.order + 1 : 0;
  const created = await prisma.coldSequenceStep.create({
    data: {
      sequenceId: shadowSequenceId,
      order,
      waitDays: 0,
      subjectTemplate: step.subjectTemplate,
      bodyTemplate: step.bodyTemplate,
      textBodyTemplate: step.textBodyTemplate,
      useAiOpener: step.useAiOpener,
      threadWithPrev: false,
    },
  });
  return created.id;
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
      vars: args.vars as never,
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
  isFirstStep: boolean;
}

export interface AdhocSendResult {
  ok: boolean;
  coldSendId?: string;
  error?: string;
}

export async function dispatchAdhocColdSend(
  input: AdhocSendInput,
): Promise<AdhocSendResult> {
  // First, so nothing is reserved, metered or generated (CAL-126).
  if (!coldSendingEnabled()) return { ok: false, error: "cold_email_off" };

  // Resolve persona from the OutreachSequence (so the "from" matches the
  // tenant's chosen persona without us needing to pass it through).
  const outreachSeq = await prisma.outreachSequence.findUnique({
    where: { id: input.outreachSequenceId },
    select: { personaFromName: true, personaReplyTo: true, personaSignatureHtml: true },
  });
  const fromName = input.fromNamePersona || outreachSeq?.personaFromName || "Callora";

  // Suppression
  const sup = await isSuppressed(input.recipientEmail, input.organizationId);
  if (sup.suppressed) return { ok: false, error: `suppressed:${sup.reason ?? "?"}` };

  // Allocate sender (prefer tenant-owned)
  const allocated = await allocateSender(null, input.organizationId);
  if (!allocated) return { ok: false, error: "no_sender_capacity" };

  // Spend cap
  const cap = await assertColdEmailSpendCap(input.organizationId);
  if (!cap.ok) return { ok: false, error: `spend_cap:${cap.scope ?? "?"}` };

  // Quota
  try {
    await meterAndCharge(input.organizationId, "EMAIL", 1);
  } catch (err) {
    if (
      err instanceof QuotaExceededError ||
      (err as { name?: string })?.name === "QuotaExceededError"
    ) {
      return { ok: false, error: "quota_exceeded" };
    }
    throw err;
  }

  // Shadow rows (so ColdSend FKs satisfy)
  const shadowSeqId = await ensureShadowSequence(
    input.outreachSequenceId,
    input.organizationId,
    fromName,
  );
  const shadowStepId = await ensureShadowStep(shadowSeqId, {
    subjectTemplate: input.subjectTemplate,
    bodyTemplate: input.bodyTemplate,
    textBodyTemplate: input.textBodyTemplate,
    useAiOpener: input.useAiOpener,
  });
  const shadowRecipientId = await ensureShadowRecipient({
    shadowSequenceId: shadowSeqId,
    organizationId: input.organizationId,
    email: input.recipientEmail,
    vars: input.vars,
  });

  // Insert ColdSend row in QUEUED state.
  const send = await prisma.coldSend.create({
    data: {
      sequenceId: shadowSeqId,
      recipientId: shadowRecipientId,
      stepId: shadowStepId,
      organizationId: input.organizationId,
      senderId: allocated.sender.id,
      email: input.recipientEmail,
      subject: "",
      bodyHtml: "",
      status: "QUEUED",
    },
  });

  // AI opener
  let vars = input.vars;
  if (input.useAiOpener) {
    const aiOpener = await generateOpener(
      { recipientEmail: input.recipientEmail, vars: input.vars },
      input.organizationId,
    );
    if (aiOpener) vars = { ...input.vars, aiOpener };
  }

  // Render
  const renderArgs: RenderArgs = {
    sendId: send.id,
    recipientId: shadowRecipientId,
    recipientEmail: input.recipientEmail,
    organizationId: input.organizationId,
    fromName,
    signatureHtml: outreachSeq?.personaSignatureHtml ?? null,
    subjectTemplate: input.subjectTemplate,
    bodyTemplate: input.bodyTemplate,
    textBodyTemplate: input.textBodyTemplate,
    vars,
    isFirstStep: input.isFirstStep,
  };
  const rendered = renderColdEmail(renderArgs);

  // Lint
  const lint = lintColdEmail({
    subject: rendered.subject,
    html: rendered.html,
    isFirstStep: input.isFirstStep,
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
    return { ok: false, coldSendId: send.id, error: "spam_lint_blocked" };
  }

  // Send
  let providerMessageId: string | null = null;
  let errorMessage: string | null = null;
  try {
    const fromHeader = formatFrom(fromName, allocated.sender.fromEmail);
    const replyTo = buildReplyTo({
      sendId: send.id,
      configured: outreachSeq?.personaReplyTo ?? allocated.sender.replyToEmail ?? null,
      fromEmail: allocated.sender.fromEmail,
    });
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
    providerMessageId = out.id;
  } catch (err) {
    errorMessage =
      err instanceof ResendError
        ? `resend_${err.status}:${err.message}`
        : (err as Error)?.message ?? "send_failed";
  }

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
    return { ok: false, coldSendId: send.id, error: errorMessage };
  }

  await recordSenderUse(allocated.sender.id);
  reportColdEmailSend(input.organizationId).catch(() => {});

  return { ok: true, coldSendId: send.id };
}
