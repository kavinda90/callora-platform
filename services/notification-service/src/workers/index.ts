/**
 * notification-service worker entrypoint.
 *
 * Two BullMQ workers:
 *   - email-campaign-dispatch: one dispatch job per run of an email marketing
 *     campaign (Resend's batch endpoint, lib/resendClient.ts).
 *   - email-automation:        tick jobs for drip-style automations.
 *
 * Imported lazily from index.ts AFTER the HTTP server is up so /health
 * responds during Redis connect.
 */
import { Worker, type Job } from "bullmq";
import { reportError, watchWorker } from "@callora/shared";
import {
  redisConnection,
  coldSequenceTickQueue,
  coldWarmupQueue,
  outreachTickQueue,
} from "../lib/queue.js";
import { emailCampaignDispatch } from "./emailCampaignWorker.js";
import { emailAutomationTick } from "./emailAutomationWorker.js";
import { coldSequenceTick } from "./coldSequenceTickWorker.js";
import { coldSendDispatch } from "./coldSendWorker.js";
import { coldWarmupTick } from "./coldWarmupWorker.js";
import { coldReplyClassify } from "./coldReplyWorker.js";
import { outreachTick } from "./outreachOrchestratorWorker.js";
import { startEmailSweep } from "./emailSweep.js";

export const emailCampaignWorker = new Worker(
  "email-campaign-dispatch",
  async (job: Job, token?: string) => {
    if (job.name === "dispatch") return emailCampaignDispatch(job as never, token);
    // Queued before there were claims (CAL-169): the dispatch job does it all now.
    if (job.name === "batch") return;
    console.warn(`[email-campaign-worker] unknown job: ${job.name}`);
  },
  {
    connection: redisConnection,
    // Resend rate limit is 100/sec — keep concurrency modest.
    concurrency: 4,
    limiter: { max: 50, duration: 1000 },
  }
);

emailCampaignWorker.on("completed", (job) =>
  console.log(`[email-campaign-worker] ${job.id} (${job.name}) ok`)
);
watchWorker(emailCampaignWorker, "notification-service");

export const emailAutomationWorker = new Worker(
  "email-automation",
  async (job: Job, token?: string) => {
    if (job.name === "tick") return emailAutomationTick(job as any, token);
    console.warn(`[email-automation-worker] unknown job: ${job.name}`);
  },
  {
    connection: redisConnection,
    concurrency: 4,
  }
);

emailAutomationWorker.on("completed", (job) =>
  console.log(`[email-automation-worker] ${job.id} (${job.name}) ok`)
);
watchWorker(emailAutomationWorker, "notification-service");

// =====================================================================
// Cold Email — Wave B
// =====================================================================
//
// Three workers:
//   cold-sequence-tick : repeatable every 60s, scans recipients due to send
//                        and enqueues per-recipient `cold-send` jobs.
//   cold-send          : per-recipient dispatcher; calls Resend, advances
//                        recipient state machine.
//   cold-warmup        : repeatable every 24h, ramps WARMING domains and
//                        auto-restores COOLDOWN domains whose window expired.
// Each worker is concurrency-bounded so a misbehaving cold campaign cannot
// starve transactional or marketing email.

export const coldSequenceTickWorker = new Worker(
  "cold-sequence-tick",
  async (job: Job) => {
    if (job.name === "tick") return coldSequenceTick(job);
    console.warn(`[cold-sequence-tick-worker] unknown job: ${job.name}`);
  },
  { connection: redisConnection, concurrency: 1 },
);
watchWorker(coldSequenceTickWorker, "notification-service");

export const coldSendWorker = new Worker(
  "cold-send",
  async (job: Job) => {
    if (job.name === "send") return coldSendDispatch(job as never);
    console.warn(`[cold-send-worker] unknown job: ${job.name}`);
  },
  {
    connection: redisConnection,
    // Resend's global limit is 100/sec; cold pool is shared with marketing
    // batch sends, so be conservative here.
    concurrency: 4,
    limiter: { max: 30, duration: 1000 },
  },
);
watchWorker(coldSendWorker, "notification-service");

export const coldReplyWorker = new Worker(
  "cold-reply",
  async (job: Job) => {
    if (job.name === "classify") return coldReplyClassify(job as never);
    console.warn(`[cold-reply-worker] unknown job: ${job.name}`);
  },
  {
    connection: redisConnection,
    // Modest concurrency — Gemini calls are the bottleneck.
    concurrency: 4,
  },
);
watchWorker(coldReplyWorker, "notification-service");

export const coldWarmupWorker = new Worker(
  "cold-warmup",
  async (job: Job) => {
    if (job.name === "tick") return coldWarmupTick(job);
    console.warn(`[cold-warmup-worker] unknown job: ${job.name}`);
  },
  { connection: redisConnection, concurrency: 1 },
);
watchWorker(coldWarmupWorker, "notification-service");

export const outreachTickWorker = new Worker(
  "outreach-tick",
  async (job: Job) => {
    if (job.name === "tick") return outreachTick(job);
    console.warn(`[outreach-tick-worker] unknown job: ${job.name}`);
  },
  { connection: redisConnection, concurrency: 1 },
);
watchWorker(outreachTickWorker, "notification-service");

// Repeatable schedules — install on boot. BullMQ dedupes by key + cron so
// re-installing on every service restart is safe.
async function installRepeatables(): Promise<void> {
  await coldSequenceTickQueue.add(
    "tick",
    {},
    {
      jobId: "cold-sequence-tick",
      repeat: { every: 60_000 },
      removeOnComplete: true,
    },
  );
  await coldWarmupQueue.add(
    "tick",
    {},
    {
      jobId: "cold-warmup",
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: true,
    },
  );
  await outreachTickQueue.add(
    "tick",
    {},
    {
      jobId: "outreach-tick",
      repeat: { every: 60_000 },
      removeOnComplete: true,
    },
  );
}
// A plain timer, not a repeat job: those vanish with Redis (CAL-169).
startEmailSweep();

installRepeatables().catch((err) =>
  reportError("startup", "notification-service", err),
);
