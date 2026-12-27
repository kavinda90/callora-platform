/**
 * Email Campaign worker: one `dispatch` job per run, which works through the
 * members of the campaign's lists in address order, 100 at a time (CAL-169).
 *
 * Before each chunk: still SENDING, organisation, sender domain and who is on the
 * lists. For each chunk:
 *   1. Leave out who has an `EmailSend` row. Those refused in an earlier run are
 *      asked again after everybody else, or they could stop each run before it
 *      reaches new people (CAL-190).
 *   2. Reserve the cost against the spend cap (CAL-128). What isn't sent is given
 *      back after the chunk.
 *      In one transaction: opt-outs, claim, EMAIL units and the rows in QUEUED.
 *   3. One request to Resend. Refused for good, it is split, so that one bad
 *      address doesn't cost 99 others their email (CAL-190).
 *   4. Each result: SENT; FAILED (refused for good); row removed and the job
 *      tried again (certainly not sent); UNKNOWN, never mailed again.
 *
 * Nobody left: SENT. If another run still had someone's email under way, look
 * again in a moment first: Resend may refuse it, and then they are owed it. A
 * paused campaign's job ends; nothing queues itself. PAUSED, so that it can be
 * resumed: the allowance or the spend cap is used up, an email is too large, or two whole batches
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
import { marketingFooter, unsubscribeFor } from "../lib/unsubscribe.js";
import { isReservedReplyAddress } from "../lib/replyToken.js";
import { assertColdEmailSpendCap, releaseColdEmailSpend, COLD_EMAIL_COST_CENTS, type CapResult } from "../lib/coldEmailBilling.js";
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
/** Good batches, or requests, before other campaigns have a turn. */
const TURN_CHUNKS = 10;
const TURN_REQUESTS = 60;
/** Parts of one refused batch: in all, and while none of them has gone out. */
const MAX_PARTS = 30;
const MAX_PARTS_NONE_SENT = 14;
/**
 * Until when another part may be asked. With the longest request (45 s) it must
 * stay below the claim expiry of workers/emailSweep.ts.
 */
const SPLIT_MS = 30_000;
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
  if (theirs) {
    await pauseEmailCampaign(organizationId, id, ["SENDING"], "WORK_PAUSED_SENDER_DOMAIN");
  } else {
    await prisma.emailCampaign.updateMany({
      where: { id, organizationId, status: "SENDING" },
      data: { status: "FAILED" },
    });
  }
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
  let batches = 0;
  let requests = 0;
  let owed = job.data.next?.owed ?? false;
  let again = job.data.next?.again ?? false;
  const here = (sent = false) =>
    after === undefined ? undefined : { after, underWay, failed, sent, owed, again };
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
    if (!members.length) {
      if (again || !owed) break;
      again = true;
      after = undefined;
      continue;
    }
    const spend: Spend = { cap: null, unspent: 0 };
    let chunk: ChunkResult;
    try {
      chunk = await sendChunk(current, run, listIds, members, again, spend);
    } finally {
      if (spend.cap) await releaseColdEmailSpend(organizationId, spend.cap, spend.unspent);
    }
    if (chunk.result === "stop") return;
    if (chunk.owed) owed = true;
    if (chunk.sent) {
      sentAny = true;
      failed = 0;
    }
    requests += chunk.requests ?? 0;
    if (chunk.result === "busy") await putBack(LOOK_AGAIN_MS, here());
    if (chunk.result === "later") {
      if (stopping.aborted) await putBack(HAND_BACK_MS, here());
      // Only tries that send nothing count towards the queue's 3; after those
      // the timer pauses the campaign.
      if (sentAny) await putBack(LOOK_AGAIN_MS, here());
      throw new Error("campaign batch not sent, try later");
    }
    if (chunk.result === "failed" && ++failed >= MAX_FAILED) {
      // Resend is down, or refuses this campaign: don't use up the whole list.
      await pauseEmailCampaign(organizationId, campaignId, ["SENDING"], "WORK_PAUSED_EMAIL_SEND_FAILED");
      return;
    }
    if (chunk.underWay) underWay = true;
    after = chunk.upTo;
    const good = chunk.result === "sent";
    if (good) batches++;
    if (batches >= TURN_CHUNKS || requests >= TURN_REQUESTS) await putBack(HAND_BACK_MS, here(good));
  }
  // Again from the beginning; someone may also have been added there since.
  if (underWay) await putBack(LOOK_AGAIN_MS);
  if (job.data.next) await putBack(HAND_BACK_MS);

  await finish(campaignId, organizationId);
}

/** What a chunk reserved, and for how many emails that certainly didn't go out. */
interface Spend {
  cap: CapResult | null;
  unspent: number;
}

interface ChunkResult {
  /**
   * `stop`: the run ends here. `later`: certainly not sent, try again. `failed`:
   * a request, but not one email is known to be sent. `none`: no request.
   * `busy`: not sent only because all customers' emails reached Resend's limit.
   */
  result: "stop" | "busy" | "later" | "sent" | "failed" | "none";
  /** At least one email went out. */
  sent?: boolean;
  /** Made to Resend. */
  requests?: number;
  /** Someone refused in an earlier run was left for the end. */
  owed?: boolean;
  /** Another run has someone's email under way. */
  underWay?: boolean;
  /** Done up to this member: not all, if their emails are large. */
  upTo: string;
}

interface Result {
  outcome: Outcome;
  /** Resend's, never its text: that can quote an address. */
  status?: number;
}

/**
 * Resend takes or refuses a request as a whole. One refused for good is asked again
 * in halves, down to the address that is the reason: a refusal is certain, so nobody
 * is mailed twice. Limited, for a campaign that is refused whoever it is for.
 */
async function sendParts<K extends { to: string; recipientId: string }>(
  kept: K[],
  mails: Map<string, SendEmailInput>,
): Promise<{ results: Map<string, Result>; failure: unknown; requests: number }> {
  const results = new Map<string, Result>();
  const until = performance.now() + SPLIT_MS;
  const parts = [kept];
  let made = 0;
  let sentAny = false;
  let failure: unknown;
  let requests = 0;
  /** Certainly not sent: for another try of the job. */
  const later = (people: K[]) => {
    for (const k of people) results.set(k.recipientId, { outcome: { kind: "refused", retry: true } });
  };
  let part: K[] | undefined;
  while ((part = parts.shift())) {
    // The first is always asked. After a refusal, a shutdown or a slow Resend ends it.
    if (requests && (stopping.aborted || performance.now() >= until)) {
      later([part, ...parts].flat());
      break;
    }
    requests++;
    try {
      const ids = await sendResendBatch(part.map((k) => mails.get(k.to)!));
      part.forEach((k, i) => {
        const id = ids[i];
        if (id) sentAny = true;
        results.set(k.recipientId, { outcome: id ? { kind: "sent", vendorId: id } : { kind: "unknown" } });
      });
    } catch (err) {
      failure = err;
      const outcome = outcomeOf(err);
      const status = err instanceof ResendError ? err.status : undefined;
      const forGood = outcome.kind === "refused" && !outcome.retry;
      if (forGood && part.length > 1 && made < (sentAny ? MAX_PARTS : MAX_PARTS_NONE_SENT)) {
        const half = Math.ceil(part.length / 2);
        parts.push(part.slice(0, half), part.slice(half));
        made += 2;
        continue;
      }
      for (const k of part) results.set(k.recipientId, { outcome, status });
      if (forGood) continue;
      // Not about an address: the other parts, refused before, wait too.
      later(parts.flat());
      break;
    }
  }
  return { results, failure, requests };
}

/** Throws when a result couldn't be saved. */
async function sendChunk(
  campaign: Campaign,
  run: number,
  listIds: string[],
  members: Array<{ email: string }>,
  /** The turn of those refused in an earlier run. */
  again: boolean,
  spend: Spend,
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
  const refused = rows.filter((r) => !mailed.has(r.email)).map((r) => r.email);
  // Only a released claim says it certainly didn't go out. A row from before
  // there were claims counts as mailed, also a failed one.
  const released = new Set<string>(
    refused.length
      ? (
          await prisma.contactAttempt.findMany({
            where: {
              organizationId,
              stepKey: { in: refused.map((e) => marketingStepKey(campaignId, e)) },
              state: "RELEASED",
            },
            select: { stepKey: true },
          })
        ).map((a: { stepKey: string }) => a.stepKey)
      : [],
  );
  const withRow = new Set(rows.map((r) => r.email));
  const askAgain = refused.filter((e) => released.has(marketingStepKey(campaignId, e)));
  const owed = !again && askAgain.length > 0;
  let todo = [...stored.keys()].filter((e) => !withRow.has(e) || (again && askAgain.includes(e)));
  let upTo = members[members.length - 1].email;
  let underWay = rows.some((r) => r.status === "QUEUED");
  let sent = false;
  let requests = 0;
  const ended = (result: ChunkResult["result"]): ChunkResult => ({ result, sent, requests, owed, underWay, upTo });
  if (todo.length) {
    // So that they don't count against the spend cap. The claim looks again.
    const optOuts: Array<{ email: string }> = await prisma.emailSuppression.findMany({
      where: { email: { in: todo }, OR: [{ organizationId }, { organizationId: null }] },
      select: { email: true },
    });
    const out = new Set(optOuts.map((o) => o.email));
    todo = todo.filter((e) => !out.has(e));
  }
  if (!todo.length) return ended("none");
  /** The next chunk goes on after the last of them, where that address comes first on the lists. */
  const onlyFirst = (n: number) => {
    todo = todo.slice(0, n);
    upTo = stored.get(todo[n - 1])![0];
  };

  // Everything that can fail is done before the claim.
  interface ContactRow {
    id: string;
    email: string | null;
    businessName: string | null;
    phone: string | null;
    address: string | null;
  }
  // Only the start: a stored field can be megabytes, and this reads 100 people.
  const contacts: ContactRow[] = await prisma.$queryRaw`
    SELECT "id", "email", left("businessName", 500) AS "businessName",
      left("phone", 500) AS "phone", left("address", 500) AS "address"
    FROM "Contact" WHERE "organizationId" = ${organizationId} AND "deletedAt" IS NULL AND "email" = ANY(${todo})`;
  const contactOf = new Map<string, ContactRow>(
    contacts.filter((c: ContactRow) => !!c.email).map((c: ContactRow) => [c.email!.toLowerCase(), c]),
  );
  const from = formatFrom(campaign.fromName, campaign.fromEmail);
  // Nobody may point replies at another send's token address (CAL-129).
  const replyTo = campaign.replyTo && !isReservedReplyAddress(campaign.replyTo) ? campaign.replyTo : undefined;
  const mails = new Map<string, SendEmailInput>();
  const sendIds = new Map<string, string>();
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
    const sendId = newSendId();
    const unsubscribe = unsubscribeFor({ recipient: to, orgId: organizationId, sendId });
    html += marketingFooter(unsubscribe);
    size += Buffer.byteLength(JSON.stringify(html));
    if (mails.size && size > MAX_BATCH) break;
    mails.set(to, {
      from,
      to,
      subject: renderSubject(campaign.subject, ctx),
      html,
      reply_to: replyTo,
      headers: unsubscribe.headers,
    });
    sendIds.set(to, sendId);
  }
  if (mails.size < todo.length) onlyFirst(mails.size);
  let cap: CapResult | null = null;
  // Again for as many as there is room for: first of the day, then of the month.
  for (let asked = 0; asked < 3 && !cap?.ok; asked++) {
    if (cap) {
      const room = Math.floor(((cap.capCents ?? 0) - (cap.currentCents ?? 0)) / COLD_EMAIL_COST_CENTS);
      if (room < 1) break;
      if (room < todo.length) onlyFirst(room);
    }
    cap = await assertColdEmailSpendCap(organizationId, todo.length).catch(() => null);
    if (!cap) {
      logger.warn({ campaignId }, "[email-campaign] spend cap not checked");
      return ended("later");
    }
  }
  if (!cap?.ok) {
    await pauseEmailCampaign(organizationId, campaignId, ["SENDING"], "WORK_PAUSED_SPEND_CAP");
    return ended("stop");
  }
  const items = todo.map((to) => ({ to, stepKey: marketingStepKey(campaignId, to), recipientId: sendIds.get(to)! }));
  spend.cap = cap;
  spend.unspent = items.length;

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

  spend.unspent -= kept.length;
  const { results, failure, requests: made } = await sendParts(kept, mails);
  requests = made;
  spend.unspent += [...results.values()].filter(({ outcome }) => outcome.kind === "refused").length;

  let unsaved: unknown;
  let unconfirmed = 0;
  for (const k of kept) {
    const { outcome, status } = results.get(k.recipientId) ?? { outcome: { kind: "unknown" } };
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
                    errorMessage: status ? `resend_${status}` : "send_failed",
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
  sent = unconfirmed < kept.length;
  if ([...results.values()].some(({ outcome }) => outcome.kind === "refused" && outcome.retry)) {
    return ended(isResendBusy(failure) ? "busy" : "later");
  }
  return ended(sent ? "sent" : "failed");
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
