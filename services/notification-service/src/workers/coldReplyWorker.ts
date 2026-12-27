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
 *      - UNSUBSCRIBE : add EmailSuppression (org-scoped) for the address we
 *                      wrote to and the sender's, recipient -> UNSUBSCRIBED,
 *                      no further sends, outreach stopped.
 *      - OOO         : push the recipient's nextSendAt forward 7 days,
 *                      keep them ACTIVE so the sequence resumes after
 *                      the auto-reply window passes.
 *      A late reply (their emails had already ended) only counts as an opt-out.
 *      - others      : just record + leave for human review.
 *   4. Marks reply.handled = true.
 *
 * All Gemini failures fall back to OTHER + manual review (see
 * lib/coldEmailAi.ts).
 */

import type { Job } from "bullmq";
import { prisma, logger, isOrgClosed } from "@callora/shared";
import { classifyReply } from "../lib/coldEmailAi.js";
import { ownSubject } from "../lib/optOut.js";
import { upsertSuppression } from "../lib/suppression.js";
import { describeVendorError } from "../lib/vendorError.js";

interface ReplyJob {
  replyId: string;
  /** The recipient's emails had already ended. Unknown after a failed first delivery. */
  late?: boolean;
}

async function ensureContactForReply(
  organizationId: string,
  email: string,
  linkedContactId: string | null,
): Promise<string | null> {
  if (linkedContactId) return linkedContactId;
  const existing = await prisma.contact.findFirst({
    where: { organizationId, email },
    select: { id: true },
  });
  if (existing) return existing.id;

  // Create a stub contact so a Deal can hang off it. businessName falls back
  // to the local part — user can rename later.
  const localPart = email.split("@")[0];
  try {
    const created = await prisma.contact.create({
      data: {
        organizationId,
        businessName: localPart || email,
        phone: "",
        email,
      },
    });
    return created.id;
  } catch {
    return null;
  }
}

const OPEN = ["PENDING", "ACTIVE", "PAUSED", "UNKNOWN"] as const;

/**
 * Wave D — cross-channel: a person who answered also gets no further CALL or EMAIL
 * step of an OutreachSequence of this organisation. After an opt-out in every
 * sequence, also a paused one; after another reply where the sequence says so.
 */
async function stopOutreach(
  organizationId: string,
  emails: string[],
  status: "UNSUBSCRIBED" | "REPLIED",
): Promise<void> {
  const optOut = status === "UNSUBSCRIBED";
  const running = { in: optOut ? [...OPEN] : ["ACTIVE" as const] };
  const rows = await prisma.outreachRecipient.findMany({
    where: { organizationId, email: { in: emails }, status: running },
    select: { id: true, sequenceId: true },
  });
  for (const row of rows) {
    if (!optOut) {
      const seq = await prisma.outreachSequence.findUnique({
        where: { id: row.sequenceId },
        select: { stopOnReply: true },
      });
      if (!seq?.stopOnReply) continue;
    }
    const { count } = await prisma.outreachRecipient.updateMany({
      where: { id: row.id, status: running },
      data: { status, nextActionAt: null },
    });
    if (!count) continue;
    await prisma.outreachSequence.update({
      where: { id: row.sequenceId },
      data: { totalReplied: { increment: 1 } },
    });
  }
}

export async function coldReplyClassify(job: Job<ReplyJob>): Promise<void> {
  const { replyId, late } = job.data;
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

  const send = reply.sendId
    ? await prisma.coldSend.findUnique({ where: { id: reply.sendId }, select: { subject: true } })
    : null;
  const { classification, summary } = await classifyReply(
    reply.bodyText,
    reply.organizationId,
    ownSubject(reply.subject ?? "", send?.subject),
  );

  let taskId: string | null = null;
  let dealId: string | null = null;

  // Whatever stops a message comes first and is never swallowed: the job runs
  // again, and each write counts once.
  if (classification === "UNSUBSCRIBE") {
    // The address we wrote to, and the one the request came from.
    const addresses = new Set([recipient.email.toLowerCase(), reply.fromEmail.toLowerCase()]);
    for (const email of addresses) {
      await upsertSuppression({
        email,
        organizationId: reply.organizationId,
        reason: "UNSUBSCRIBED",
        source: "COLD_REPLY",
      });
    }
    const { count } = await prisma.coldRecipient.updateMany({
      where: { id: recipient.id, status: { not: "UNSUBSCRIBED" } },
      data: { status: "UNSUBSCRIBED", nextSendAt: null },
    });
    if (count) {
      await prisma.coldSequence.update({
        where: { id: reply.sequenceId },
        data: { totalUnsubscribed: { increment: 1 } },
      });
    }
    await stopOutreach(reply.organizationId, [...addresses], "UNSUBSCRIBED");
  } else {
    // Not the From address: anyone who holds the reply address can write any there.
    await stopOutreach(reply.organizationId, [recipient.email], "REPLIED");
  }

  if (classification === "OOO") {
    // Defer 7 days, keep recipient ACTIVE so the sequence resumes.
    const nextSendAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await prisma.coldRecipient.updateMany({
      where: { id: recipient.id, status: "ACTIVE" },
      data: { nextSendAt },
    });
    // Resume only what this reply itself paused, and not after a real answer.
    const answer =
      late === false &&
      (await prisma.coldReply.findFirst({
        where: { recipientId: recipient.id, id: { not: reply.id }, classification: { not: "OOO" } },
        select: { id: true },
      }));
    if (answer === null) {
      await prisma.coldRecipient.updateMany({
        where: { id: recipient.id, status: "REPLIED" },
        data: { status: "ACTIVE", nextSendAt },
      });
    }
  } else if (classification === "INTERESTED" && !late) {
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
      recipient.email,
      linkedContact ? recipient.contactId : null,
    );

    try {
      const task = await prisma.task.create({
        data: {
          organizationId: reply.organizationId,
          title: `Reply from ${recipient.email}`,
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
            title: `Cold inbound — ${recipient.email}`,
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
