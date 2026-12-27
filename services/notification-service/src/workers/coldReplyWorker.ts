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
import { prisma, isOrgClosed } from "@callora/shared";
import { classifyReply } from "../lib/coldEmailAi.js";
import { cutText } from "../lib/mergeTags.js";
import { ownSubject } from "../lib/optOut.js";
import { upsertSuppression } from "../lib/suppression.js";
import { replyJudged } from "../lib/unreadReply.js";

interface ReplyJob {
  replyId: string;
  /** The recipient's emails had already ended. Unknown after a failed first delivery. */
  late?: boolean;
  /** This reply is what stopped the recipient's emails. */
  paused?: boolean;
}

/** More replies than this from one person in 24 hours: no Gemini, and From isn't believed. */
const MAX_REPLIES_A_DAY = 5;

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

type Tx = Pick<typeof prisma, "task" | "deal" | "coldReply">;

interface ReplyRef {
  id: string;
  recipientId: string;
  sequenceId: string;
}

/** Another reply of this person that isn't automatic. */
async function answered(reply: ReplyRef): Promise<boolean> {
  const answer = await prisma.coldReply.findFirst({
    where: { recipientId: reply.recipientId, id: { not: reply.id }, classification: { not: "OOO" } },
    select: { id: true },
  });
  return answer !== null;
}

/** This person clicked a link, in a sequence that stops on it. */
async function clicked(reply: ReplyRef): Promise<boolean> {
  const seq = await prisma.coldSequence.findUnique({ where: { id: reply.sequenceId }, select: { stopOnClick: true } });
  if (!seq?.stopOnClick) return false;
  const click = await prisma.coldSend.findFirst({
    where: { recipientId: reply.recipientId, clickedAt: { not: null } },
    select: { id: true },
  });
  return click !== null;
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
  const { replyId, late, paused } = job.data;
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
  const send = reply.sendId
    ? await prisma.coldSend.findUnique({ where: { id: reply.sendId }, select: { subject: true, email: true } })
    : null;
  const subject = ownSubject(reply.subject ?? "", send?.subject);
  if (!recipient) {
    // Only their address is left to block. Not left unhandled: it would be queued
    // again every day (CAL-216).
    const { classification } = await classifyReply(reply.bodyText, reply.organizationId, subject, true);
    if (send && classification === "UNSUBSCRIBE") {
      await upsertSuppression({
        email: send.email,
        organizationId: reply.organizationId,
        reason: "UNSUBSCRIBED",
        source: "COLD_REPLY",
      });
    }
    await prisma.coldReply.update({ where: { id: reply.id }, data: { handled: true } });
    return;
  }

  // Up to this reply, which may be read weeks later (CAL-216).
  const until = new Date(reply.receivedAt);
  const recent = await prisma.coldReply.findMany({
    where: { recipientId: recipient.id, receivedAt: { gte: new Date(until.getTime() - 24 * 60 * 60 * 1000), lte: until } },
    select: { id: true },
    take: MAX_REPLIES_A_DAY + 1,
  });
  const flood = recent.length > MAX_REPLIES_A_DAY;

  // Judged once: a second try could get another answer from Gemini, and pays again.
  let { classification, summary } = reply;
  if (!reply.classifiedAt) {
    const judged = await classifyReply(
      reply.bodyText,
      reply.organizationId,
      subject,
      flood,
    );
    classification = judged.classification;
    summary = judged.summary || null;
    try {
      await prisma.coldReply.update({
        where: { id: reply.id },
        data: { classification, summary, classifiedAt: new Date() },
      });
    } catch (err) {
      // An opt-out goes on: a second try could be judged differently.
      if (classification !== "UNSUBSCRIBE") throw err;
    }
  }

  // Whatever stops a message comes first and is never swallowed: the job runs
  // again, and each write counts once.
  if (classification === "UNSUBSCRIBE") {
    // The address we wrote to, and the one the request came from.
    const addresses = new Set([recipient.email.toLowerCase()]);
    if (!flood) addresses.add(reply.fromEmail.toLowerCase());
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
  // Everything that stops a message is written.
  await replyJudged(reply.id);

  if (classification === "OOO") {
    // Defer 7 days, keep recipient ACTIVE so the sequence resumes.
    const nextSendAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await prisma.coldRecipient.updateMany({
      where: { id: recipient.id, status: "ACTIVE" },
      data: { nextSendAt },
    });
    // Resume only what this reply itself paused, and not after a real answer or a
    // click that stops the sequence.
    const resume = paused === true && !(await answered(reply)) && !(await clicked(reply));
    if (resume) {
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

    // Together with "handled", so that a second try doesn't make them twice.
    await prisma.$transaction(async (tx: Tx) => {
      // Another job may have the same reply (CAL-216): the first one wins.
      const { count } = await tx.coldReply.updateMany({
        where: { id: reply.id, handled: false },
        data: { handled: true },
      });
      if (!count) return;
      const task = await tx.task.create({
        data: {
          organizationId: reply.organizationId,
          title: `Reply from ${recipient.email}`,
          description: summary || cutText(reply.bodyText, 1000),
          contactId,
          leadId: linkedLead ? recipient.leadId : null,
        },
      });
      const deal =
        contactId &&
        (await tx.deal.create({
          data: {
            organizationId: reply.organizationId,
            title: `Cold inbound — ${recipient.email}`,
            stage: "PROSPECT",
            contactId,
            notes: summary,
          },
        }));
      await tx.coldReply.update({
        where: { id: reply.id },
        data: { taskId: task.id, dealId: deal ? deal.id : null },
      });
    });
    return;
  }

  await prisma.coldReply.update({
    where: { id: reply.id },
    data: { classification, summary, classifiedAt: reply.classifiedAt ?? new Date(), handled: true },
  });
}
