import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { describeVendorError } from "./vendorError.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export const redisConnection = new Redis(REDIS_URL, {
  maxRetriesPerRequest: null,
});

redisConnection.on("error", (err: Error) => {
  console.error("[notification-service] Redis connection error:", describeVendorError(err));
});

// Email marketing dispatch queue. Mirrors backend/src/lib/queue.ts so the
// email-campaign worker (Agent 5E) can pick jobs off the same queue name
// regardless of which service enqueued them.
export const emailCampaignQueue = new Queue("email-campaign-dispatch", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 24 * 7, count: 1000 },
    removeOnFail: false,
    attempts: 3,
    backoff: { type: "exponential", delay: 30_000 },
  },
});

export const emailAutomationQueue = new Queue("email-automation", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 24 * 7, count: 1000 },
    removeOnFail: false,
    attempts: 3,
    backoff: { type: "exponential", delay: 30_000 },
  },
});

// Tenant outbound webhook queue — also referenced from notification-service
// because the resend webhook handler emits EMAIL_OPENED/EMAIL_CLICKED events
// to subscribed tenant webhooks.
export const tenantWebhookQueue = new Queue("tenant-webhook-deliveries", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 24 * 7, count: 1000 },
    removeOnFail: false,
    attempts: 3,
    backoff: { type: "exponential", delay: 30_000 },
  },
});

// =====================================================================
// Cold Email — Wave B
// =====================================================================
//
// Two queues:
//   cold-sequence-tick : repeatable job (every 60s) that scans ColdRecipient
//                        rows due for the next step and enqueues per-recipient
//                        send jobs. One job per cycle, jobId="tick".
//   cold-send          : one job per (recipient, step) actually dispatched
//                        through Resend. Concurrency-limited so we respect
//                        Resend's 100/sec global ceiling and per-domain caps.
//
// Both queues are isolated from email-marketing so a misbehaving cold
// campaign can't starve transactional or blast email.
export const coldSequenceTickQueue = new Queue("cold-sequence-tick", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 6, count: 100 },
    removeOnFail: { age: 60 * 60 * 24 * 7, count: 200 },
    attempts: 1,
  },
});

export const coldSendQueue = new Queue("cold-send", {
  connection: redisConnection,
  defaultJobOptions: {
    // A finished job that is kept also keeps its id, so a step that was put off
    // could not be queued again, yet filled every tick for all customers (CAL-124).
    removeOnComplete: true,
    // The same for a failed job. One attempt: the tick queues again, and the
    // claim of lib/emailClaim.ts keeps it one email (CAL-169).
    removeOnFail: true,
    attempts: 1,
  },
});

// Wave C — inbound reply classification + CRM hydration. One job per
// ColdReply row. Concurrency-bounded so a burst of replies doesn't soak
// Gemini quota.
export const coldReplyQueue = new Queue("cold-reply", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 24 * 7, count: 1000 },
    removeOnFail: false,
    // About four hours: a reply may ask us to stop, and must outlast an outage.
    attempts: 10,
    backoff: { type: "exponential", delay: 30_000 },
  },
});

// Wave D — multi-channel orchestrator. Repeatable tick (60s) advances
// OutreachRecipient rows through their step list, calling cold-send for
// EMAIL steps and POSTing calling-service for CALL steps.
export const outreachTickQueue = new Queue("outreach-tick", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 6, count: 100 },
    removeOnFail: { age: 60 * 60 * 24 * 7, count: 200 },
    attempts: 1,
  },
});

export const coldWarmupQueue = new Queue("cold-warmup", {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: { age: 60 * 60 * 24 * 30, count: 200 },
    removeOnFail: { age: 60 * 60 * 24 * 7, count: 100 },
    attempts: 1,
  },
});
