/**
 * Email Campaign worker.
 *
 *   dispatch job → fans out into N batch jobs (100 emails each)
 *   batch job    → renders + sends via Resend.batch.send, writes EmailSend rows
 *
 * Pause-aware: between batches the dispatch job re-reads campaign.status; if
 * PAUSED, it requeues itself with a 30s delay rather than continuing.
 *
 * Quota: meterAndCharge runs per BATCH so quota exhaustion is a clean failure
 * point at a batch boundary.
 */
import type { Job } from "bullmq";
import { Resend } from "resend";
import { prisma, meterAndCharge, isOrgBlocked, QuotaExceededError, logger } from "@callora/shared";
import { emailCampaignQueue } from "../lib/queue.js";
import { renderMergeTags, buildMergeContext } from "../lib/mergeTags.js";
import { isSuppressed } from "../lib/email.js";
import { formatFrom, ownsSenderAddress } from "../lib/senderAddress.js";
import { pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";

const BATCH_SIZE = 100;

interface DispatchJobData {
  campaignId: string;
  organizationId: string;
}
interface BatchJobData {
  campaignId: string;
  organizationId: string;
  emails: string[];
}

let _resend: Resend | null = null;
function getResend(): Resend | null {
  if (_resend) return _resend;
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  _resend = new Resend(key);
  return _resend;
}

async function gatherRecipients(
  campaignId: string,
  organizationId: string
): Promise<string[]> {
  // Only the organisation's own lists, whatever links are stored (CAL-103).
  const lists = await prisma.emailCampaignList.findMany({
    where: { campaignId, list: { organizationId } },
    select: { listId: true },
  });
  if (!lists.length) return [];
  const members = await prisma.emailRecipientListMember.findMany({
    where: {
      listId: { in: lists.map((l: { listId: string }) => l.listId) },
      list: { organizationId },
      unsubscribedAt: null,
    },
    select: { email: true },
  });
  const distinct: string[] = Array.from(
    new Set<string>(
      members.map((m: { email: string }) => m.email.toLowerCase())
    )
  );
  const allowed: string[] = [];
  for (const e of distinct) {
    const sup = await isSuppressed(e, organizationId);
    if (!sup.suppressed) allowed.push(e);
  }
  return allowed;
}

/**
 * Stops a campaign whose sender isn't at a verified domain of the organisation
 * (CAL-119): paused when the domain is theirs but not ready, so they can resume
 * it, failed otherwise.
 */
async function stoppedForSender(campaign: {
  id: string;
  organizationId: string;
  fromEmail: string;
}): Promise<boolean> {
  const { id, organizationId, fromEmail } = campaign;
  if (await ownsSenderAddress(organizationId, fromEmail, { verified: true })) return false;
  const theirs = await ownsSenderAddress(organizationId, fromEmail, { verified: false });
  logger.warn({ campaignId: id, theirs }, "[email-campaign] sender domain can't be used");
  // Only a running campaign: a late batch must not change a finished one.
  await prisma.emailCampaign.updateMany({
    where: { id, organizationId, status: "SENDING" },
    data: { status: theirs ? "PAUSED" : "FAILED" },
  });
  return true;
}

/** Who of these, or of the whole campaign, was mailed already: resuming starts from the full list. */
async function mailedAlready(campaignId: string, emails?: string[]): Promise<Set<string>> {
  const sends = await prisma.emailSend.findMany({
    where: { campaignId, email: emails && { in: emails }, status: { not: "FAILED" } },
    select: { email: true },
  });
  return new Set(sends.map((s: { email: string }) => s.email));
}

export async function emailCampaignDispatch(
  job: Job<DispatchJobData>
): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) return;
  const { campaignId, organizationId } = job.data;
  const campaign = await prisma.emailCampaign.findFirst({
    where: { id: campaignId, organizationId },
  });
  if (!campaign) {
    logger.warn({ campaignId }, "[email-campaign] dispatch: campaign not found");
    return;
  }
  // Organisation blocked or being deleted: a paused campaign must not requeue
  // for ever (CAL-070, CAL-124).
  if (await isOrgBlocked(organizationId)) {
    await pauseEmailCampaign(organizationId, campaignId, ["SENDING", "SCHEDULED"]);
    return;
  }
  if (campaign.status === "PAUSED") {
    await emailCampaignQueue.add("dispatch", job.data, {
      jobId: `dispatch:${campaignId}:${Date.now()}`,
      delay: 30_000,
    });
    return;
  }
  if (campaign.status !== "SENDING") {
    logger.info(
      { campaignId, status: campaign.status },
      "[email-campaign] dispatch: not in SENDING — skip"
    );
    return;
  }

  if (await stoppedForSender(campaign)) return;

  const mailed = await mailedAlready(campaignId);
  const recipients = (await gatherRecipients(campaignId, organizationId)).filter((e) => !mailed.has(e));
  if (!recipients.length) {
    await prisma.emailCampaign.update({
      where: { id: campaignId },
      data: { status: "SENT", sentAt: new Date() },
    });
    return;
  }

  await prisma.emailCampaign.update({
    where: { id: campaignId },
    data: { totalRecipients: mailed.size + recipients.length },
  });

  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const slice = recipients.slice(i, i + BATCH_SIZE);
    await emailCampaignQueue.add(
      "batch",
      { campaignId, organizationId, emails: slice } satisfies BatchJobData
    );
  }
}

export async function emailCampaignBatch(job: Job<BatchJobData>): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) return;
  const { campaignId, organizationId } = job.data;

  const campaign = await prisma.emailCampaign.findFirst({
    where: { id: campaignId, organizationId },
  });
  if (!campaign) return;
  if (campaign.status === "PAUSED" || campaign.status === "FAILED") return;
  // Organisation blocked or being deleted: store no addresses either (CAL-070, CAL-124).
  if (await isOrgBlocked(organizationId)) {
    await pauseEmailCampaign(organizationId, campaignId, ["SENDING"]);
    return;
  }
  // Again for every batch: the domain can be removed or paused in between.
  if (await stoppedForSender(campaign)) return;

  const mailed = await mailedAlready(campaignId, job.data.emails);
  const emails = job.data.emails.filter((e) => !mailed.has(e));
  if (!emails.length) return finishIfDone(campaignId, organizationId);

  try {
    await meterAndCharge(organizationId, "EMAIL", emails.length);
  } catch (err: any) {
    if (
      err instanceof QuotaExceededError ||
      err?.name === "QuotaExceededError"
    ) {
      // Blocked since the check above: a failed campaign can't be resumed (CAL-124).
      if (err.blocked) {
        await pauseEmailCampaign(organizationId, campaignId, ["SENDING"]);
        return;
      }
      await prisma.emailCampaign.update({
        where: { id: campaignId },
        data: { status: "FAILED" },
      });
      for (const e of emails) {
        await prisma.emailSend
          .create({
            data: {
              campaignId,
              organizationId,
              email: e,
              status: "FAILED",
              failedAt: new Date(),
              errorMessage: `quota_exceeded: ${err.message}`,
            },
          })
          .catch(() => {});
      }
      return;
    }
    throw err;
  }

  const contacts = await prisma.contact.findMany({
    where: { organizationId, email: { in: emails } },
    select: {
      id: true,
      email: true,
      businessName: true,
      phone: true,
      address: true,
    },
  });
  type ContactRow = (typeof contacts)[number];
  const contactsByEmail = new Map<string, ContactRow>(
    contacts
      .filter((c: ContactRow) => !!c.email)
      .map((c: ContactRow) => [c.email!.toLowerCase(), c])
  );

  const client = getResend();
  const sentRows: Array<{
    email: string;
    messageId: string | null;
    error: string | null;
    contactId: string | null;
  }> = [];

  if (!client) {
    for (const e of emails) {
      sentRows.push({
        email: e,
        messageId: null,
        error: "RESEND_API_KEY not configured",
        contactId: contactsByEmail.get(e)?.id ?? null,
      });
    }
  } else {
    const FROM = formatFrom(campaign.fromName, campaign.fromEmail);
    const payload = emails.map((e) => {
      const contact = contactsByEmail.get(e) ?? null;
      const ctx = buildMergeContext({ email: e, contact });
      return {
        from: FROM,
        to: e,
        subject: renderMergeTags(campaign.subject, ctx),
        html: renderMergeTags(campaign.htmlBody, ctx),
        ...(campaign.replyTo ? { reply_to: campaign.replyTo } : {}),
      };
    });

    try {
      const { data, error } = await (client as any).batch.send(payload);
      if (error) {
        for (const e of emails) {
          sentRows.push({
            email: e,
            messageId: null,
            error: (error as any)?.message ?? "batch_failed",
            contactId: contactsByEmail.get(e)?.id ?? null,
          });
        }
      } else {
        const ids: any[] = (data as any)?.data ?? data ?? [];
        emails.forEach((e, i) => {
          sentRows.push({
            email: e,
            messageId: ids?.[i]?.id ?? null,
            error: null,
            contactId: contactsByEmail.get(e)?.id ?? null,
          });
        });
      }
    } catch (err: any) {
      for (const e of emails) {
        sentRows.push({
          email: e,
          messageId: null,
          error: err?.message ?? "send_failed",
          contactId: contactsByEmail.get(e)?.id ?? null,
        });
      }
    }
  }

  let successCount = 0;
  for (const r of sentRows) {
    await prisma.emailSend
      .create({
        data: {
          campaignId,
          organizationId,
          email: r.email,
          contactId: r.contactId,
          status: r.error ? "FAILED" : "SENT",
          providerMessageId: r.messageId,
          sentAt: r.error ? null : new Date(),
          failedAt: r.error ? new Date() : null,
          errorMessage: r.error,
        },
      })
      .catch(() => {});
    if (!r.error) successCount++;
  }

  await prisma.emailCampaign.update({
    where: { id: campaignId },
    data: { totalSent: { increment: successCount } },
  });
  await finishIfDone(campaignId, organizationId);
}

/** Counts the stored sends, because `totalSent` misses some if a batch stops halfway. */
async function finishIfDone(campaignId: string, organizationId: string): Promise<void> {
  const updated = await prisma.emailCampaign.findUnique({
    where: { id: campaignId },
  });
  if (
    updated &&
    updated.status === "SENDING" &&
    (await mailedAlready(campaignId)).size >= updated.totalRecipients
  ) {
    await prisma.emailCampaign.update({
      where: { id: campaignId },
      data: { status: "SENT", sentAt: new Date() },
    });
    try {
      const { enqueueAutomationRun } = await import(
        "../routes/emailMarketing.js"
      );
      await enqueueAutomationRun(organizationId, "CAMPAIGN_COMPLETE", {
        data: { campaignId },
      });
    } catch (err) {
      logger.warn({ err }, "[email-campaign] CAMPAIGN_COMPLETE trigger failed");
    }
  }
}
