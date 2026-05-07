/**
 * notification-service worker entrypoint.
 *
 * Two BullMQ workers:
 *   - email-campaign-dispatch: dispatch + batch jobs for email marketing
 *     campaigns (Resend.batch.send under the hood).
 *   - email-automation:        tick jobs for drip-style automations.
 *
 * Imported lazily from index.ts AFTER the HTTP server is up so /health
 * responds during Redis connect.
 */
import { Worker, type Job } from "bullmq";
import {
  redisConnection,
  coldSequenceTickQueue,
  coldWarmupQueue,
  outreachTickQueue,
} from "../lib/queue.js";
import {
  emailCampaignDispatch,
  emailCampaignBatch,
} from "./emailCampaignWorker.js";
import { emailAutomationTick } from "./emailAutomationWorker.js";
import { coldSequenceTick } from "./coldSequenceTickWorker.js";
import { coldSendDispatch } from "./coldSendWorker.js";
import { coldWarmupTick } from "./coldWarmupWorker.js";
import { coldReplyClassify } from "./coldReplyWorker.js";
import { outreachTick } from "./outreachOrchestratorWorker.js";

export const emailCampaignWorker = new Worker(
  "email-campaign-dispatch",
  async (job: Job) => {
    if (job.name === "dispatch") return emailCampaignDispatch(job as any);
    if (job.name === "batch") return emailCampaignBatch(job as any);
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
emailCampaignWorker.on("failed", (job, err) =>
  console.error(
    `[email-campaign-worker] ${job?.id} (${job?.name}) failed: ${err.message}`
  )
);
emailCampaignWorker.on("error", (err) =>
  console.error("[email-campaign-worker] error:", err)
);

export const emailAutomationWorker = new Worker(
  "email-automation",
  async (job: Job) => {
    if (job.name === "tick") return emailAutomationTick(job as any);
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
emailAutomationWorker.on("failed", (job, err) =>
  console.error(
    `[email-automation-worker] ${job?.id} (${job?.name}) failed: ${err.message}`
  )
);
emailAutomationWorker.on("error", (err) =>
  console.error("[email-automation-worker] error:", err)
);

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
coldSequenceTickWorker.on("failed", (job, err) =>
  console.error(
    `[cold-sequence-tick-worker] ${job?.id} failed: ${err.message}`,
  ),
);
coldSequenceTickWorker.on("error", (err) =>
  console.error("[cold-sequence-tick-worker] error:", err),
);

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
coldSendWorker.on("failed", (job, err) =>
  console.error(`[cold-send-worker] ${job?.id} failed: ${err.message}`),
);
coldSendWorker.on("error", (err) =>
  console.error("[cold-send-worker] error:", err),
);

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
coldReplyWorker.on("failed", (job, err) =>
  console.error(`[cold-reply-worker] ${job?.id} failed: ${err.message}`),
);
coldReplyWorker.on("error", (err) =>
  console.error("[cold-reply-worker] error:", err),
);

export const coldWarmupWorker = new Worker(
  "cold-warmup",
  async (job: Job) => {
    if (job.name === "tick") return coldWarmupTick(job);
    console.warn(`[cold-warmup-worker] unknown job: ${job.name}`);
  },
  { connection: redisConnection, concurrency: 1 },
);
coldWarmupWorker.on("failed", (job, err) =>
  console.error(`[cold-warmup-worker] ${job?.id} failed: ${err.message}`),
);
coldWarmupWorker.on("error", (err) =>
  console.error("[cold-warmup-worker] error:", err),
);

export const outreachTickWorker = new Worker(
  "outreach-tick",
  async (job: Job) => {
    if (job.name === "tick") return outreachTick(job);
    console.warn(`[outreach-tick-worker] unknown job: ${job.name}`);
  },
  { connection: redisConnection, concurrency: 1 },
);
outreachTickWorker.on("failed", (job, err) =>
  console.error(`[outreach-tick-worker] ${job?.id} failed: ${err.message}`),
);
outreachTickWorker.on("error", (err) =>
  console.error("[outreach-tick-worker] error:", err),
);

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
installRepeatables().catch((err) =>
  console.error("[cold-email] failed to install repeatables:", err),
);
