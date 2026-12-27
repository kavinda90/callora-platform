/**
 * Email Campaign worker: one `dispatch` job per run, which works through the
 * members of the campaign's lists in address order, 100 at a time (CAL-169).
 *
 * Before each chunk: still SENDING, organisation, sender domain and who is on the
 * lists. For each chunk:
 *   1. Leave out who has an `EmailSend` row, unless that was a refusal in an
 *      earlier run.
 *   2. In one transaction: opt-outs, claim, EMAIL units and the rows in QUEUED.
 *   3. One request to Resend.
 *   4. Each result: SENT; FAILED (refused for good); row removed and the job
 *      tried again (certainly not sent); UNKNOWN, never mailed again.
 *
 * Nobody left: SENT. If another run still had someone's email under way, look
 * again in a moment first: Resend may refuse it, and then they are owed it. A
 * paused campaign's job ends; nothing queues itself. PAUSED, so that it can be
 * resumed: the allowance is used up, an email is too large, or two whole batches
 * in a row weren't sent. A shutdown puts the job back, and so do ten good batches,
 * so that other campaigns have a turn (CAL-192).
 */
import { DelayedError, type Job } from "bullmq";
import {
  prisma,
  isOrgBlocked,
  releaseStep,
  logger,
  reportError,
  stopping,
} from "@callora/shared";
import { renderMergeTags, renderSubject, buildMergeContext, TooLargeError, MAX_EMAIL } from "../lib/mergeTags.js";
import { sendResendBatch, isResendBusy, ResendError, type SendEmailInput } from "../lib/resendClient.js";
import { formatFrom, ownsSenderAddress } from "../lib/senderAddress.js";
import { isReservedReplyAddress } from "../lib/replyToken.js";
import { pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";
import type { DispatchJobData } from "../lib/campaignJob.js";
import {
  claimEmails,
  marketingStepKey,
  newSendId,
  outcomeOf,
  settleEmail,
  StepGoneError,
  type Outcome,
  type Tx,
} from "../lib/emailClaim.js";

const CHUNK_SIZE = 100;
/** Bytes of HTML as sent: a control character takes six. */
const MAX_BATCH = 4_000_000;
/** Requests before other campaigns have a turn. */
const TURN_CHUNKS = 10;
/** Whole batches in a row with no email sent, before the rest is kept back. */
const MAX_FAILED = 2;
const HAND_BACK_MS = 1_000;
/** Ends at the latest once the timer marks an abandoned claim unknown. */
const LOOK_AGAIN_MS = 30_000;

interface Campaign {
  id: string;
  organizationId: string;
  fromName: string;
  fromEmail: string;
  replyTo: string | null;
  subject: string;
  htmlBody: string;
}

/**
 * Stops a campaign whose sender isn't at a verified domain of the organisation
 * (CAL-119): paused when the domain is theirs but not ready, so they can resume
 * it, failed otherwise.
 */
async function stoppedForSender(campaign: Campaign): Promise<boolean> {
  const { id, organizationId, fromEmail } = campaign;
  if (await ownsSenderAddress(organizationId, fromEmail, { verified: true })) return false;
  const theirs = await ownsSenderAddress(organizationId, fromEmail, { verified: false });
  logger.warn({ campaignId: id, theirs }, "[email-campaign] sender domain can't be used");
  // Only a running campaign: a late job must not change a finished one.
  await prisma.emailCampaign.updateMany({
    where: { id, organizationId, status: "SENDING" },
    data: { status: theirs ? "PAUSED" : "FAILED" },
  });
  return true;
}

/** Still on one of these lists. Only the organisation's own, whatever links are stored (CAL-103). */
const onLists = (organizationId: string, listIds: string[]) => ({
  listId: { in: listIds },
  list: { organizationId, deletedAt: null },
  unsubscribedAt: null,
});

export async function emailCampaignDispatch(job: Job<DispatchJobData>, token?: string): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) return;
  const { campaignId, organizationId, run, scheduledAt } = job.data;
  // Queued before there were claims.
  if (typeof run !== "number") return;
  const own = { id: campaignId, organizationId, deletedAt: null };

  const campaign = await prisma.emailCampaign.findFirst({ where: own });
  if (!campaign) return;
  if (scheduledAt !== undefined && campaign.scheduledAt?.getTime() !== scheduledAt) return;
  // Organisation blocked or being deleted: store no addresses (CAL-070, CAL-124).
  if (await isOrgBlocked(organizationId)) {
    await pauseEmailCampaign(organizationId, campaignId, ["SENDING", "SCHEDULED"]);
    return;
  }
  if (campaign.status === "SCHEDULED" && scheduledAt !== undefined) {
    const { count } = await prisma.emailCampaign.updateMany({
      where: { ...own, status: "SCHEDULED", scheduledAt: new Date(scheduledAt) },
      data: { status: "SENDING", sentAt: new Date() },
    });
    if (!count) return;
  } else if (campaign.status !== "SENDING") {
    return;
  }

  /** The same job, so that no attempt or stall is spent. */
  const putBack = async (ms: number, next?: DispatchJobData["next"]): Promise<never> => {
    if (next || job.data.next) await job.updateData({ ...job.data, next });
    await job.moveToDelayed(Date.now() + ms, token);
    throw new DelayedError();
  };

  // Everybody up to here is done, but for someone whose email was under way.
  let after = job.data.next?.after;
  let underWay = job.data.next?.underWay ?? false;
  let requests = 0;
  const here = (sent = false) => (after === undefined ? undefined : { after, underWay, failed, sent });
  let sentAny = job.data.next?.sent ?? false;
  let failed = job.data.next?.failed ?? 0;
  for (;;) {
    if (stopping.aborted) await putBack(HAND_BACK_MS, here());
    const current = await prisma.emailCampaign.findFirst({ where: { ...own, status: "SENDING" } });
    if (!current) return;
    if (await isOrgBlocked(organizationId)) {
      await pauseEmailCampaign(organizationId, campaignId, ["SENDING"]);
      return;
    }
    // Again for every chunk: the domain can be removed or paused in between.
    if (await stoppedForSender(current)) return;

    const lists = await prisma.emailCampaignList.findMany({
      where: { campaignId, list: { organizationId, deletedAt: null } },
      select: { listId: true },
    });
    const listIds: string[] = lists.map((l: { listId: string }) => l.listId);
    const members: Array<{ email: string }> = listIds.length
      ? await prisma.emailRecipientListMember.findMany({
          where: { ...onLists(organizationId, listIds), ...(after !== undefined && { email: { gt: after } }) },
          orderBy: { email: "asc" },
          take: CHUNK_SIZE,
          select: { email: true },
        })
      : [];
    if (!members.length) break;
    const chunk = await sendChunk(current, run, listIds, members);
    if (chunk.result === "stop") return;
    if (chunk.result === "busy") await putBack(LOOK_AGAIN_MS, here());
    if (chunk.result === "later") {
      // Only tries that send nothing count towards the queue's 3; after those
      // the timer pauses the campaign.
      if (sentAny) await putBack(LOOK_AGAIN_MS, here());
      throw new Error("campaign batch not sent, try later");
    }
    if (chunk.result === "sent") {
      sentAny = true;
      failed = 0;
    }
    if (chunk.result === "failed" && ++failed >= MAX_FAILED) {
      // Resend is down, or refuses this campaign: don't use up the whole list.
      await pauseEmailCampaign(organizationId, campaignId, ["SENDING"], "WORK_PAUSED_EMAIL_SEND_FAILED");
      return;
    }
    if (chunk.underWay) underWay = true;
    after = chunk.upTo;
    if (chunk.result === "sent" && ++requests >= TURN_CHUNKS) await putBack(HAND_BACK_MS, here(true));
  }
  // Again from the beginning; someone may also have been added there since.
  if (underWay) await putBack(LOOK_AGAIN_MS);
  if (job.data.next) await putBack(HAND_BACK_MS);

  await finish(campaignId, organizationId);
}

interface ChunkResult {
  /**
   * `stop`: the run ends here. `later`: certainly not sent, try again. `failed`:
   * a request, but not one email is known to be sent. `none`: no request.
   * `busy`: not sent only because all customers' emails reached Resend's limit.
   */
  result: "stop" | "busy" | "later" | "sent" | "failed" | "none";
  /** Another run has someone's email under way. */
  underWay?: boolean;
  /** Done up to this member: not all, if their emails are large. */
  upTo: string;
}

/** Throws when a result couldn't be saved. */
async function sendChunk(
  campaign: Campaign,
  run: number,
  listIds: string[],
  members: Array<{ email: string }>,
): Promise<ChunkResult> {
  const { id: campaignId, organizationId } = campaign;
  /** Lower-case address → as stored on the lists. */
  const stored = new Map<string, string[]>();
  for (const { email } of members) {
    const lower = email.toLowerCase();
    stored.set(lower, [...(stored.get(lower) ?? []), email]);
  }

  const rows: Array<{ email: string; status: string; failedAt: Date | null }> = await prisma.emailSend.findMany({
    where: { campaignId, organizationId, email: { in: [...stored.keys()] } },
    select: { email: true, status: true, failedAt: true },
  });
  const refusedEarlier = (r: { status: string; failedAt: Date | null }) =>
    r.status === "FAILED" && r.failedAt !== null && r.failedAt.getTime() < run;
  const mailed = new Set(rows.filter((r) => !refusedEarlier(r)).map((r) => r.email));
  const again = rows.filter((r) => !mailed.has(r.email)).map((r) => r.email);
  // Only a released claim says it certainly didn't go out. A row from before
  // there were claims counts as mailed, also a failed one.
  const released = new Set<string>(
    again.length
      ? (
          await prisma.contactAttempt.findMany({
            where: {
              organizationId,
              stepKey: { in: again.map((e) => marketingStepKey(campaignId, e)) },
              state: "RELEASED",
            },
            select: { stepKey: true },
          })
        ).map((a: { stepKey: string }) => a.stepKey)
      : [],
  );
  const withRow = new Set(rows.map((r) => r.email));
  let todo = [...stored.keys()].filter(
    (e) => !withRow.has(e) || (!mailed.has(e) && released.has(marketingStepKey(campaignId, e))),
  );
  let upTo = members[members.length - 1].email;
  let underWay = rows.some((r) => r.status === "QUEUED");
  const ended = (result: ChunkResult["result"]): ChunkResult => ({ result, underWay, upTo });
  if (!todo.length) return ended("none");

  // Everything that can fail is done before the claim.
  const contacts = await prisma.contact.findMany({
    where: { organizationId, email: { in: todo } },
    select: { id: true, email: true, businessName: true, phone: true, address: true },
  });
  type ContactRow = (typeof contacts)[number];
  const contactOf = new Map<string, ContactRow>(
    contacts.filter((c: ContactRow) => !!c.email).map((c: ContactRow) => [c.email!.toLowerCase(), c]),
  );
  const from = formatFrom(campaign.fromName, campaign.fromEmail);
  // Nobody may point replies at another send's token address (CAL-129).
  const replyTo = campaign.replyTo && !isReservedReplyAddress(campaign.replyTo) ? campaign.replyTo : undefined;
  const mails = new Map<string, SendEmailInput>();
  let size = 0;
  for (const to of todo) {
    const ctx = buildMergeContext({ email: to, contact: contactOf.get(to) ?? null });
    let html: string;
    try {
      html = renderMergeTags(campaign.htmlBody, ctx, { max: MAX_EMAIL });
    } catch (err) {
      if (!(err instanceof TooLargeError)) throw err;
      logger.warn({ campaignId }, "[email-campaign] email too large");
      await pauseEmailCampaign(organizationId, campaignId, ["SENDING"], "WORK_PAUSED_EMAIL_TOO_LARGE");
      return ended("stop");
    }
    size += Buffer.byteLength(JSON.stringify(html));
    if (mails.size && size > MAX_BATCH) break;
    mails.set(to, { from, to, subject: renderSubject(campaign.subject, ctx), html, reply_to: replyTo });
  }
  if (mails.size < todo.length) {
    todo = [...mails.keys()];
    // Where that address comes first on the lists; the next chunk goes on after it.
    upTo = stored.get(todo[todo.length - 1])![0];
  }
  const items = todo.map((to) => ({ to, stepKey: marketingStepKey(campaignId, to), recipientId: newSendId() }));

  let kept: Array<(typeof items)[number] & { attemptId: string }> = [];
  try {
    const { taken } = await claimEmails(organizationId, items, async (tx: Tx, won) => {
      const running = await tx.emailCampaign.findFirst({
        where: { id: campaignId, organizationId, status: "SENDING", deletedAt: null },
        select: { id: true },
      });
      if (!running) throw new StepGoneError();
      const addresses = won.map((w) => w.to);
      const there = new Set(
        (
          await tx.emailRecipientListMember.findMany({
            where: { ...onLists(organizationId, listIds), email: { in: addresses.flatMap((a) => stored.get(a) ?? []) } },
            select: { email: true },
          })
        ).map((m: { email: string }) => m.email.toLowerCase()),
      );
      // Refused by another copy of this run since we looked.
      const failed = await tx.emailSend.findMany({
        where: { campaignId, organizationId, email: { in: addresses }, status: "FAILED" },
        select: { email: true, failedAt: true, status: true },
      });
      const refusedNow = new Set(
        failed.filter((r: (typeof rows)[number]) => !refusedEarlier(r)).map((r: { email: string }) => r.email),
      );
      kept = [];
      for (const w of won) {
        if (there.has(w.to) && !refusedNow.has(w.to)) kept.push(w);
        else await releaseStep(tx, w.attemptId);
      }
      if (!kept.length) return;
      // One row per person: an earlier refusal makes way.
      await tx.emailSend.deleteMany({
        where: { campaignId, organizationId, status: "FAILED", email: { in: kept.map((k) => k.to) } },
      });
      await tx.emailSend.createMany({
        data: kept.map((k) => ({
          id: k.recipientId,
          campaignId,
          organizationId,
          email: k.to,
          contactId: contactOf.get(k.to)?.id ?? null,
          status: "QUEUED" as const,
        })),
      });
    });
    if (taken.some((t) => t.state === "CLAIMED")) underWay = true;
  } catch (err) {
    if (err instanceof StepGoneError) return ended("stop");
    if ((err as { name?: string })?.name !== "QuotaExceededError") throw err;
    // Paused, not failed: what is left can be sent later.
    await pauseEmailCampaign(
      organizationId,
      campaignId,
      ["SENDING"],
      (err as { blocked?: boolean }).blocked ? undefined : "WORK_PAUSED_EMAIL_QUOTA",
    );
    return ended("stop");
  }
  if (!kept.length) return ended("none");

  let ids: Array<string | null> = [];
  let failure: unknown;
  let notSent: Outcome | undefined;
  try {
    ids = await sendResendBatch(kept.map((k) => mails.get(k.to)!));
  } catch (err) {
    failure = err;
    notSent = outcomeOf(err);
  }

  let unsaved: unknown;
  let unconfirmed = 0;
  for (const [i, k] of kept.entries()) {
    const id = ids[i];
    const outcome: Outcome = notSent ?? (id ? { kind: "sent", vendorId: id } : { kind: "unknown" });
    if (outcome.kind !== "sent") unconfirmed++;
    const row = { id: k.recipientId, organizationId };
    try {
      await settleEmail(k.attemptId, outcome, async (tx) => {
        if (outcome.kind === "sent") {
          await tx.emailSend.updateMany({
            where: row,
            data: { status: "SENT", sentAt: new Date(), providerMessageId: outcome.vendorId },
          });
          await tx.emailCampaign.updateMany({
            where: { id: campaignId, organizationId },
            data: { totalSent: { increment: 1 } },
          });
        } else if (outcome.kind === "refused" && outcome.retry) {
          await tx.emailSend.deleteMany({ where: row });
        } else {
          await tx.emailSend.updateMany({
            where: row,
            data:
              outcome.kind === "unknown"
                ? { status: "UNKNOWN", errorMessage: "result_unknown" }
                : {
                    status: "FAILED",
                    failedAt: new Date(),
                    // The status only: a vendor's text can quote the address.
                    errorMessage: failure instanceof ResendError ? `resend_${failure.status}` : "send_failed",
                  },
          });
        }
      });
    } catch (err) {
      // The claim expires to unknown. The others are still saved.
      unsaved = err;
    }
  }

  if (unconfirmed) {
    if (failure) reportError("job", "notification-service", failure);
    logger.warn({ campaignId, count: unconfirmed }, "[email-campaign] not confirmed as sent");
  }
  if (unsaved) throw unsaved;
  if (notSent?.kind === "refused" && notSent.retry) return ended(isResendBusy(failure) ? "busy" : "later");
  return ended(unconfirmed === kept.length ? "failed" : "sent");
}

/** Nobody left. Only the copy that changes the status triggers automations. */
async function finish(campaignId: string, organizationId: string): Promise<void> {
  const totalRecipients = await prisma.emailSend.count({ where: { campaignId, organizationId } });
  const { count } = await prisma.emailCampaign.updateMany({
    where: { id: campaignId, organizationId, status: "SENDING", deletedAt: null },
    data: { status: "SENT", sentAt: new Date(), totalRecipients },
  });
  if (!count) return;
  try {
    const { enqueueAutomationRun } = await import("../routes/emailMarketing.js");
    await enqueueAutomationRun(organizationId, "CAMPAIGN_COMPLETE", { data: { campaignId } });
  } catch (err) {
    logger.warn({ name: (err as Error)?.name }, "[email-campaign] CAMPAIGN_COMPLETE trigger failed");
  }
}
