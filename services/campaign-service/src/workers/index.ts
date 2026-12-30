import { Worker, Job } from "bullmq";
import { isOrgBlocked, reportError, watchWorker } from "@callora/shared";
import { callQueue, redisConnection } from "../lib/queue.js";
import {
  campaignWorker,
  handBack,
  pauseCampaign,
  retryRound,
  CampaignCallJobData,
} from "./campaignWorker.js";
import { startMissedCalls } from "./missedCalls.js";
import { startSweep } from "./sweep.js";
import { trialExpiryWorker } from "./trialExpiryWorker.js";
import { callCompletedWorker, CallCompletedJobData } from "./callCompletedWorker.js";
import { promptPromotionWorker } from "./promptPromotionWorker.js";
import { coachingDigestWorker } from "./coachingDigestWorker.js";
import { costRollupWorker } from "./costRollupWorker.js";
import { scorecardWorker } from "./scorecardWorker.js";
import { cohortFunnelWorker } from "./cohortFunnelWorker.js";
import {
  acquireSlot,
  releaseSlot,
  renewSlot,
  SLOT_RENEW_MS,
  SlotAcquisition,
} from "../lib/tenantConcurrency.js";
import { noisyNeighborWorker } from "./noisyNeighborWorker.js";
import { tenantMarginWorker } from "./tenantMarginWorker.js";

export const campaignCallsWorker = new Worker<any>(
  "campaign-calls",
  async (job: Job<any>, token?: string) => {
    if (job.name === "processCampaignCalls") {
      // Wave O3 — per-tenant concurrency gate. Delayed if the org is at
      // its cap or the noisy-neighbor breaker has throttled it.
      const data = job.data as CampaignCallJobData;
      const jobId = job.id as string;
      let slot: SlotAcquisition;
      try {
        // Before the gate: a job refused a slot comes back, and a blocked
        // organisation's job must end here (CAL-124).
        if (await isOrgBlocked(data.organizationId)) {
          await pauseCampaign(data.campaignId, data.organizationId, "WORK_PAUSED_ORG_BLOCKED");
          console.warn(`[worker] campaign ${data.campaignId} paused: organisation blocked`);
          return { status: "PAUSED_QUOTA", processed: 0 };
        }
        slot = await acquireSlot(data.organizationId, jobId);
      } catch (err) {
        // A failed lookup must not leave the campaign RUNNING with no job.
        reportError("job", "campaign-service", err);
        return await retryRound(job as Job<CampaignCallJobData>, token, 0);
      }
      // The same job, not a new one, so that `Campaign.jobId` stays right.
      if (!slot.acquired) return await handBack(job, token, slot.retryDelayMs ?? 2_500);
      const renew = setInterval(
        () => void renewSlot(data.organizationId, jobId).catch(() => undefined),
        SLOT_RENEW_MS,
      );
      try {
        return await campaignWorker(job as Job<CampaignCallJobData>, token);
      } finally {
        clearInterval(renew);
        await releaseSlot(data.organizationId, jobId);
      }
    }
    if (job.name === "noisyNeighbor") {
      return await noisyNeighborWorker(job);
    }
    if (job.name === "tenantMargin") {
      return await tenantMarginWorker(job);
    }
    if (job.name === "checkTrialExpiry") {
      return await trialExpiryWorker(job);
    }
    if (job.name === "callCompleted") {
      return await callCompletedWorker(job as Job<CallCompletedJobData>);
    }
    if (job.name === "promptPromotion") {
      return await promptPromotionWorker(job);
    }
    if (job.name === "coachingDigest") {
      return await coachingDigestWorker(job);
    }
    if (job.name === "costRollup") {
      return await costRollupWorker(job);
    }
    if (job.name === "scorecard") {
      return await scorecardWorker(job);
    }
    if (job.name === "cohortFunnel") {
      return await cohortFunnelWorker(job);
    }
    console.warn(`Unknown job name received on campaign-calls queue: ${job.name}`);
  },
  {
    connection: redisConnection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
  }
);

campaignCallsWorker.on("completed", (job) => {
  console.log(`[worker] Job ${job.id} (${job.name}) completed`);
});

watchWorker(campaignCallsWorker, "campaign-service");
startSweep();
startMissedCalls();

// Schedule daily trial expiry check at 9am UTC
callQueue
  .add(
    "checkTrialExpiry",
    {},
    {
      repeat: { pattern: "0 9 * * *" },
      jobId: "trial-expiry-check",
    }
  )
  .catch((err) => {
    reportError("startup", "campaign-service", err);
  });

// Wave F3 — auto-promote prompt-A/B winners hourly.
callQueue
  .add(
    "promptPromotion",
    {},
    {
      repeat: { pattern: "7 * * * *" },
      jobId: "prompt-promotion",
    }
  )
  .catch((err) => {
    reportError("startup", "campaign-service", err);
  });

// Wave F5 — weekly coaching digest. Mondays 13:00 UTC (after the prior
// week wraps in every US timezone).
callQueue
  .add(
    "coachingDigest",
    {},
    {
      repeat: { pattern: "0 13 * * 1" },
      jobId: "coaching-digest-weekly",
    }
  )
  .catch((err) => {
    reportError("startup", "campaign-service", err);
  });

// Wave F7 — daily cost rollup, 02:00 UTC (after yesterday wraps everywhere).
callQueue
  .add("costRollup", {}, { repeat: { pattern: "0 2 * * *" }, jobId: "cost-rollup-daily" })
  .catch((err) => reportError("startup", "campaign-service", err));

// Wave F8 — daily scorecard scan, 03:30 UTC.
callQueue
  .add("scorecard", {}, { repeat: { pattern: "30 3 * * *" }, jobId: "scorecard-daily" })
  .catch((err) => reportError("startup", "campaign-service", err));

// Wave F8 — weekly cohort funnel snapshot, Mondays 14:00 UTC (after F5 digest).
callQueue
  .add("cohortFunnel", {}, { repeat: { pattern: "0 14 * * 1" }, jobId: "cohort-funnel-weekly" })
  .catch((err) => reportError("startup", "campaign-service", err));

// Wave O3 — noisy-neighbor breaker tick (every 60s).
callQueue
  .add("noisyNeighbor", {}, { repeat: { pattern: "* * * * *" }, jobId: "noisy-neighbor-tick" })
  .catch((err) => reportError("startup", "campaign-service", err));

// Wave O3 — daily per-tenant gross-margin snapshot, 02:30 UTC
// (just after the F7 cost rollup so vapiCostCents are populated).
callQueue
  .add("tenantMargin", {}, { repeat: { pattern: "30 2 * * *" }, jobId: "tenant-margin-daily" })
  .catch((err) => reportError("startup", "campaign-service", err));
