/**
 * CAL-169 — every minute: email claims nobody settled become unknown, and the
 * rows of unknown sends say so. While marketing email is off, it also stops what
 * is stored as running (lib/marketingReset.ts). While campaigns are on, one that
 * no job will continue is paused. While automations are on, due runs are queued.
 * It sends nothing itself and starts nothing that wasn't running.
 *
 * A plain timer like campaign-service's sweep, not a BullMQ repeat job: those
 * vanish with Redis. It works for all organisations.
 */
import { expireClaims, prisma, reportError, stopping } from "@callora/shared";
import { stopMarketingWhileOff } from "../lib/marketingReset.js";
import { EMAIL_AUTOMATIONS_ENABLED, EMAIL_CAMPAIGNS_ENABLED } from "../lib/marketingSwitches.js";
import { emailAutomationQueue, emailCampaignQueue } from "../lib/queue.js";
import { servesCampaign, type DispatchJobData } from "../lib/campaignJob.js";
import { pauseEmailCampaign } from "../lib/pauseBlockedOrgs.js";
import { within } from "../lib/within.js";
import { queueUnreadReplies } from "./unreadReplies.js";

const INTERVAL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;
/** A campaign changed more recently may still be getting its job. */
const CAMPAIGN_IDLE_MS = 60_000;
const QUEUE_TIMEOUT_MS = 10_000;
/** Runs queued in one round. A queued run is moved ahead once it is taken. */
const DUE_RUNS = 500;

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
  // An automation run stopped while its email was with the mail server (D-012).
  await prisma.$executeRaw`
    UPDATE "EmailAutomationRun" r SET "status" = 'UNKNOWN'
    FROM "ContactAttempt" a
    WHERE a."channel" = 'EMAIL' AND a."state" = 'UNKNOWN'
      AND a."claimedAt" >= (now() AT TIME ZONE 'UTC') - interval '7 days'
      AND r."id" = a."recipientId" AND r."organizationId" = a."organizationId" AND r."status" IN ('CANCELED', 'PAUSED')
      AND a."stepKey" = 'automation:' || r."id" || ':' || r."currentStep"`;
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

/**
 * The one place that queues automation steps. A run without `_next` (from before
 * CAL-169) is never found.
 *
 * In turns: every organisation's first due run comes before anybody's second. The
 * turn is also the job's priority, or a job added last would wait behind all of
 * another organisation's.
 */
async function queueDueRuns(): Promise<void> {
  if (!EMAIL_AUTOMATIONS_ENABLED) return;
  // The time may have decimals. CASE: one bad value must not stop everybody's runs.
  const runs: Array<{ id: string; currentStep: number; turn: number }> = await prisma.$queryRaw`
    SELECT "id", "currentStep", "turn" FROM (
      SELECT "id", "currentStep", "due",
        (row_number() OVER (PARTITION BY "organizationId" ORDER BY "due", "id"))::int AS "turn"
      FROM (
        SELECT "id", "organizationId", "currentStep",
          CASE WHEN jsonb_typeof("context"->'_next'->'at') = 'number'
            THEN ("context"->'_next'->>'at')::numeric END AS "due"
        FROM "EmailAutomationRun" WHERE "status" = 'RUNNING'
      ) r
      WHERE "due" <= ${Date.now()}
    ) d
    ORDER BY "turn", "due"
    LIMIT ${DUE_RUNS}`;
  for (const run of runs) {
    // Removed when done, so that the same step can be queued again. The run
    // itself counts the tries.
    await within(
      emailAutomationQueue.add(
        "tick",
        { runId: run.id },
        {
          jobId: `tick-${run.id}-${run.currentStep}`,
          priority: run.turn,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
      QUEUE_TIMEOUT_MS,
    );
  }
}

export async function emailSweep(): Promise<void> {
  // Each part runs even if another fails. `core` expires claims too; both may.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await markUnknownSends().catch(report);
  await stopMarketingWhileOff();
  await pauseCampaignsWithoutJob().catch(report);
  await queueDueRuns().catch(report);
}

export function startEmailSweep(): void {
  let busy = false;
  // Also after each start; the job ids keep it to once a day.
  let repliesDue = 0;
  let repliesBusy = false;
  const timer = setInterval(() => {
    if (stopping.aborted) return;
    // On its own: a slow queue must not hold up the rest.
    if (!repliesBusy && Date.now() >= repliesDue) {
      repliesBusy = true;
      queueUnreadReplies()
        .then(() => (repliesDue = Date.now() + DAY_MS))
        .catch(report)
        .finally(() => (repliesBusy = false));
    }
    if (busy) return;
    busy = true;
    void emailSweep().finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
}
