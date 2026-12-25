/**
 * Cold-reply classification + CRM hydration worker — Wave C.
 *
 *   1. Loads the ColdReply row.
 *   2. Asks Gemini to classify (INTERESTED | NOT_INTERESTED | OOO |
 *      UNSUBSCRIBE | QUESTION | OTHER) + 1-sentence summary.
 *   3. Side effects per classification:
 *      - INTERESTED  : create a Task ("Reply from <email>") + a Deal in
 *                      PROSPECT stage (or attach to existing Contact when
 *                      one matches). Best-effort.
 *      - UNSUBSCRIBE : add EmailSuppression (org-scoped), recipient ->
 *                      UNSUBSCRIBED, no further sends.
 *      - OOO         : push the recipient's nextSendAt forward 7 days,
 *                      keep them ACTIVE so the sequence resumes after
 *                      the auto-reply window passes.
 *      - others      : just record + leave for human review.
 *   4. Marks reply.handled = true.
 *
 * All Gemini failures fall back to OTHER + manual review (see
 * lib/coldEmailAi.ts).
 */

import type { Job } from "bullmq";
import { prisma, logger, isOrgClosed } from "@callora/shared";
import { classifyReply } from "../lib/coldEmailAi.js";
import { describeVendorError } from "../lib/vendorError.js";

interface ReplyJob {
  replyId: string;
}

async function ensureContactForReply(
  organizationId: string,
  fromEmail: string,
  recipientHint: { contactId: string | null; email: string },
): Promise<string | null> {
  if (recipientHint.contactId) return recipientHint.contactId;
  const existing = await prisma.contact.findFirst({
    where: { organizationId, email: fromEmail },
    select: { id: true },
  });
  if (existing) return existing.id;

  // Create a stub contact so a Deal can hang off it. businessName falls back
  // to the local part — user can rename later.
  const localPart = fromEmail.split("@")[0];
  try {
    const created = await prisma.contact.create({
      data: {
        organizationId,
        businessName: localPart || fromEmail,
        phone: "",
        email: fromEmail,
      },
    });
    return created.id;
  } catch {
    return null;
  }
}

export async function coldReplyClassify(job: Job<ReplyJob>): Promise<void> {
  const { replyId } = job.data;
  const reply = await prisma.coldReply.findUnique({ where: { id: replyId } });
  if (!reply) return;
  if (reply.handled) return;
  // Organisation being deleted: no Gemini call, contact, task or deal (CAL-070).
  if (await isOrgClosed(reply.organizationId)) {
    await prisma.coldReply.update({ where: { id: reply.id }, data: { handled: true } });
    return;
  }

  const recipient = await prisma.coldRecipient.findUnique({
    where: { id: reply.recipientId },
    select: { id: true, email: true, contactId: true, leadId: true, organizationId: true },
  });
  if (!recipient) return;

  const { classification, summary } = await classifyReply(
    reply.bodyText,
    reply.organizationId,
  );

  let taskId: string | null = null;
  let dealId: string | null = null;

  if (classification === "UNSUBSCRIBE") {
    await prisma.emailSuppression
      .upsert({
        where: {
          email_organizationId: {
            email: reply.fromEmail,
            organizationId: reply.organizationId,
          },
        },
        update: { reason: "UNSUBSCRIBED", source: "COLD_REPLY" },
        create: {
          email: reply.fromEmail,
          organizationId: reply.organizationId,
          reason: "UNSUBSCRIBED",
          source: "COLD_REPLY",
        },
      })
      .catch(() => {});
    await prisma.coldRecipient.update({
      where: { id: recipient.id },
      data: { status: "UNSUBSCRIBED", nextSendAt: null },
    });
    await prisma.coldSequence.update({
      where: { id: reply.sequenceId },
      data: { totalUnsubscribed: { increment: 1 } },
    });
  } else if (classification === "OOO") {
    // Defer 7 days, keep recipient ACTIVE so the sequence resumes.
    await prisma.coldRecipient.updateMany({
      where: { id: recipient.id, status: { in: ["REPLIED", "ACTIVE"] } },
      data: {
        status: "ACTIVE",
        nextSendAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });
  } else if (classification === "INTERESTED") {
    // A stored link to another organisation's record is ignored (CAL-103).
    const own = (id: string | null) => ({ id: id ?? "", organizationId: reply.organizationId });
    const linkedContact =
      recipient.contactId &&
      (await prisma.contact.findFirst({ where: own(recipient.contactId), select: { id: true } }));
    const linkedLead =
      recipient.leadId &&
      (await prisma.lead.findFirst({ where: own(recipient.leadId), select: { id: true } }));
    const contactId = await ensureContactForReply(
      reply.organizationId,
      reply.fromEmail,
      { contactId: linkedContact ? recipient.contactId : null, email: recipient.email },
    );

    try {
      const task = await prisma.task.create({
        data: {
          organizationId: reply.organizationId,
          title: `Reply from ${reply.fromEmail}`,
          description: summary || reply.bodyText.slice(0, 1000),
          contactId: contactId ?? null,
          leadId: linkedLead ? recipient.leadId : null,
        },
      });
      taskId = task.id;
    } catch (err) {
      logger.warn(
        { err: describeVendorError(err), replyId },
        "[cold-reply] task create failed",
      );
    }

    if (contactId) {
      try {
        const deal = await prisma.deal.create({
          data: {
            organizationId: reply.organizationId,
            title: `Cold inbound — ${reply.fromEmail}`,
            stage: "PROSPECT",
            contactId,
            notes: summary || null,
          },
        });
        dealId = deal.id;
      } catch (err) {
        logger.warn(
          { err: describeVendorError(err), replyId },
          "[cold-reply] deal create failed",
        );
      }
    }
  }

  // Wave D — cross-channel propagation. If this email recipient is also
  // part of an active OutreachSequence (matched by email + org), update
  // those rows so the orchestrator stops dispatching CALL/EMAIL steps.
  try {
    const outreachRows = await prisma.outreachRecipient.findMany({
      where: {
        organizationId: reply.organizationId,
        email: reply.fromEmail,
        status: "ACTIVE",
      },
      select: { id: true, sequenceId: true },
    });
    for (const o of outreachRows) {
      const oseq = await prisma.outreachSequence.findUnique({
        where: { id: o.sequenceId },
        select: { stopOnReply: true },
      });
      if (!oseq?.stopOnReply) continue;
      await prisma.outreachRecipient.update({
        where: { id: o.id },
        data: {
          status: classification === "UNSUBSCRIBE" ? "UNSUBSCRIBED" : "REPLIED",
          nextActionAt: null,
        },
      });
      await prisma.outreachSequence.update({
        where: { id: o.sequenceId },
        data: { totalReplied: { increment: 1 } },
      });
    }
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err), replyId },
      "[cold-reply] outreach cross-channel update failed",
    );
  }

  await prisma.coldReply.update({
    where: { id: reply.id },
    data: {
      classification,
      summary: summary || null,
      taskId,
      dealId,
      classifiedAt: new Date(),
      handled: true,
    },
  });
}
