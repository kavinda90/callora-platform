import { Worker, Job } from "bullmq";
import { reportError, watchWorker } from "@callora/shared";
import { billingQueue, redisConnection } from "../lib/queue.js";
import { usageReporterWorker } from "./usageReporterWorker.js";
import { dunningWorker } from "./dunningWorker.js";
import { planReportWorker } from "./planReportWorker.js";

export const billingJobsWorker = new Worker<any>(
  "billing-jobs",
  async (job: Job<any>) => {
    if (job.name === "reportUsage") {
      return await usageReporterWorker(job);
    }
    if (job.name === "dunningTick") {
      return await dunningWorker(job);
    }
    if (job.name === "planReport") {
      return await planReportWorker();
    }
    console.warn(`[billing-worker] unknown job: ${job.name}`);
  },
  {
    connection: redisConnection,
    concurrency: 1,
  }
);

billingJobsWorker.on("completed", (job) => {
  console.log(`[billing-worker] job ${job.id} (${job.name}) completed`);
});

watchWorker(billingJobsWorker, "billing-service");

// Schedule the hourly usage reporter (top of every hour, UTC).
billingQueue
  .add(
    "reportUsage",
    {},
    {
      repeat: { pattern: "0 * * * *" },
      jobId: "billing-usage-reporter",
    }
  )
  .catch((err) => {
    reportError("startup", "billing-service", err);
  });

// Schedule the hourly dunning tick (15 minutes past the hour to avoid
// overlapping with the usage reporter).
billingQueue
  .add(
    "dunningTick",
    {},
    {
      repeat: { pattern: "15 * * * *" },
      jobId: "billing-dunning-tick",
    }
  )
  .catch((err) => {
    reportError("startup", "billing-service", err);
  });

// Once a day: customers whose plan isn't the one they pay for (CAL-207).
billingQueue
  .add(
    "planReport",
    {},
    {
      repeat: { pattern: "40 5 * * *" },
      jobId: "billing-plan-report",
    }
  )
  .catch((err) => {
    reportError("startup", "billing-service", err);
  });
