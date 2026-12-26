/**
 * CAL-169 — every minute: email claims nobody settled become unknown, and the
 * rows of unknown sends say so. While marketing email is off, it also stops what
 * is stored as running (lib/marketingReset.ts). While campaigns are on, one that
 * no job will continue is paused. It sends and starts nothing.
 *
 * A plain timer like campaign-service's sweep, not a BullMQ repeat job: those
 * vanish with Redis. It works for all organisations.
 */
import { expireClaims, prisma, reportError, stopping } from "@callora/shared";
import { stopMarketingWhileOff } from "../lib/marketingReset.js";
import { EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";
import { emailCampaignQueue } from "../lib/queue.js";
import { servesCampaign, type DispatchJobData } from "../lib/campaignJob.js";
import { pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { within } from "../lib/within.js";

const INTERVAL_MS = 60_000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;
/** A campaign changed more recently may still be getting its job. */
const CAMPAIGN_IDLE_MS = 60_000;
const QUEUE_TIMEOUT_MS = 10_000;

const report = (err: unknown) => reportError("job", "notification-service", err);

/**
 * A send whose process died, or whose result wasn't saved, still says QUEUED.
 * Joined in the database: after an outage there can be 100,000 of them.
 */
async function markUnknownSends(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "ColdSend" s SET "status" = 'UNKNOWN'
    FROM "ContactAttempt" a
    WHERE a."channel" = 'EMAIL' AND a."state" = 'UNKNOWN'
      AND a."claimedAt" >= (now() AT TIME ZONE 'UTC') - interval '7 days'
      AND s."id" = a."recipientId" AND s."organizationId" = a."organizationId" AND s."status" = 'QUEUED'`;
  await prisma.$executeRaw`
    UPDATE "EmailSend" s SET "status" = 'UNKNOWN'
    FROM "ContactAttempt" a
    WHERE a."channel" = 'EMAIL' AND a."state" = 'UNKNOWN'
      AND a."claimedAt" >= (now() AT TIME ZONE 'UTC') - interval '7 days'
      AND s."id" = a."recipientId" AND s."organizationId" = a."organizationId" AND s."status" = 'QUEUED'`;
}

/** The job was lost or gave up. A person has to resume the campaign. */
async function pauseCampaignsWithoutJob(): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) return;
  const unchangedSince = new Date(Date.now() - CAMPAIGN_IDLE_MS);
  const campaigns = await prisma.emailCampaign.findMany({
    where: { status: { in: ["SENDING", "SCHEDULED"] }, updatedAt: { lte: unchangedSince } },
    select: { id: true, organizationId: true, status: true, scheduledAt: true },
  });
  if (!campaigns.length) return;
  // Read after the campaigns. If the queue can't be read, nothing is paused.
  const jobs = await within(
    emailCampaignQueue.getJobs(["delayed", "waiting", "prioritized", "paused", "active"]),
    QUEUE_TIMEOUT_MS,
  );
  for (const campaign of campaigns) {
    if (jobs.some((job) => servesCampaign(job?.data as DispatchJobData | undefined, campaign))) continue;
    await pauseEmailCampaign(
      campaign.organizationId,
      campaign.id,
      [campaign.status as "SENDING" | "SCHEDULED"],
      "WORK_PAUSED_EMAIL_JOB_LOST",
      unchangedSince,
    ).catch(report);
  }
}

export async function emailSweep(): Promise<void> {
  // Each part runs even if another fails. `core` expires claims too; both may.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await markUnknownSends().catch(report);
  await stopMarketingWhileOff();
  await pauseCampaignsWithoutJob().catch(report);
}

export function startEmailSweep(): void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopping.aborted) return;
    busy = true;
    void emailSweep().finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
}
