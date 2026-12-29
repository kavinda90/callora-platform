/**
 * crm-service worker entrypoint.
 *
 * Hosts the daily second erase of deleted organisations (CAL-106), the end of
 * what is kept of them for a set time (CAL-121) and the
 * tenant outbound webhook delivery worker. Each WebhookDelivery
 * row produced by routes that emit tenant events is processed exactly once
 * (one job per row) with HMAC signing and BullMQ retry.
 */
import { Worker, type Job } from "bullmq";
import { reportError, watchWorker } from "@callora/shared";
import { lateEraseQueue, redisConnection } from "../lib/queue.js";
import { eraseRecentlyDeleted } from "../services/orgDeletion.js";
import { eraseExpired } from "../services/retention.js";
import {
  webhookDeliveryWorker,
  type WebhookDeliveryJobData,
} from "./webhookDeliveryWorker.js";

export const tenantWebhookDeliveryWorker = new Worker<WebhookDeliveryJobData>(
  "tenant-webhook-deliveries",
  async (job: Job<WebhookDeliveryJobData>) => webhookDeliveryWorker(job),
  {
    connection: redisConnection,
    concurrency: 8,
  }
);

tenantWebhookDeliveryWorker.on("completed", (job) =>
  console.log(`[tenant-webhook-worker] ${job.id} delivered`)
);
watchWorker(tenantWebhookDeliveryWorker, "crm-service");

const lateEraseWorker = new Worker("gdpr-late-erase", async () => {
  // Both, even if one fails; then the job fails and is tried again.
  const [late, expired] = await Promise.allSettled([eraseRecentlyDeleted(), eraseExpired()]);
  if (late.status === "rejected") throw late.reason;
  if (expired.status === "rejected") throw expired.reason;
  return { organizations: late.value, expired: expired.value };
}, {
  connection: redisConnection,
  // One pass over a large organisation may take four minutes (`orgDeletion.ts`).
  lockDuration: 5 * 60_000,
});
watchWorker(lateEraseWorker, "crm-service");

// BullMQ keeps one schedule, however often this runs.
lateEraseQueue
  .add("eraseLateRows", {}, { repeat: { pattern: "45 4 * * *", tz: "UTC" }, jobId: "gdpr-late-erase-daily" })
  .catch((err) => reportError("startup", "crm-service", err));
