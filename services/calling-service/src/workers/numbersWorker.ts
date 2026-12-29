import { UnrecoverableError, Worker, Job } from "bullmq";
import { watchWorker } from "@callora/shared";
import { redisConnection } from "../lib/queue.js";
import { numbersQueue } from "../lib/numberQueue.js";
import {
  provisionDedicated,
  releaseForOrg,
  rotatePoolNumber,
  findPoolNumbersDueForRotation,
  findLeftNumbers,
  reportUnknownNumbers,
  setupStopped,
  getProvisioningMode,
  NumberPurchasesOffError,
} from "../services/numberProvisioner.js";
import { NUMBER_PURCHASES_ENABLED } from "../lib/numberPurchases.js";
import { eraseCallsAtVapi } from "../services/deletedCalls.js";
import { runReputationCheck } from "../services/numberReputation.js";

const QUEUE = "numbers";

export function startNumbersWorker(): Worker {
  const worker = new Worker(
    QUEUE,
    async (job: Job) => {
      switch (job.name) {
        case "provision": {
          const { orgId, areaCode } = job.data as {
            orgId: string;
            areaCode?: string;
          };
          if (!orgId) throw new Error("provision: missing orgId");
          try {
            return await provisionDedicated(orgId, areaCode);
          } catch (err) {
            // Every signup and payment asks for one. Nothing is wrong.
            if (err instanceof NumberPurchasesOffError) {
              await setupStopped(orgId, null);
              return { skipped: "number_purchases_off" };
            }
            if (err instanceof UnrecoverableError || job.attemptsMade + 1 >= (job.opts?.attempts ?? 1)) {
              // Its own failure must not hide the reason.
              await setupStopped(orgId, "Your phone number could not be set up. Please try again.").catch(() => undefined);
            }
            throw err;
          }
        }
        case "release": {
          const { orgId } = job.data as { orgId: string };
          if (!orgId) throw new Error("release: missing orgId");
          return await releaseForOrg(orgId);
        }
        case "rotate-one": {
          const { poolRowId } = job.data as { poolRowId: string };
          if (!poolRowId) throw new Error("rotate-one: missing poolRowId");
          await rotatePoolNumber(poolRowId);
          return { rotated: poolRowId };
        }
        case "rotate-pool": {
          // Cron-fired; fan out one rotate-one job per due row so each rotation
          // can fail/retry independently.
          const due = await findPoolNumbersDueForRotation();
          for (const id of due) {
            await numbersQueue.add(
              "rotate-one",
              { poolRowId: id },
              { jobId: `rotate-one-${id}-${Date.now()}` }
            );
          }
          return { fannedOut: due.length };
        }
        case "find-left": {
          const left = await findLeftNumbers();
          for (const orgId of left) {
            await numbersQueue.add("release", { orgId }, { jobId: `release-${orgId}-${Date.now()}` });
          }
          // Last: when Twilio can't be asked, the releases are queued all the same.
          return { released: left.length, unknown: await reportUnknownNumbers() };
        }
        case "erase-calls":
          return await eraseCallsAtVapi();
        case "reputation-scan": {
          // Wave F6 — daily carrier-feed pull + answer-rate decay scan.
          return await runReputationCheck();
        }
        default:
          throw new Error(`numbersWorker: unknown job ${job.name}`);
      }
    },
    // One at a time: a purchase holds a database connection for its lock, and needs another.
    { connection: redisConnection, concurrency: 1 }
  );

  watchWorker(worker, "calling-service");

  return worker;
}

/**
 * Schedule the weekly pool rotation cron. Idempotent — BullMQ
 * deduplicates by repeat key.
 */
export async function scheduleWeeklyPoolRotation(): Promise<void> {
  // Pool rotation only matters in pool mode. In vapi-managed/byo modes the
  // rotation cron is a no-op and we skip scheduling it entirely.
  if (getProvisioningMode() !== "pool" || !NUMBER_PURCHASES_ENABLED) return;
  await numbersQueue.add(
    "rotate-pool",
    {},
    {
      repeat: { pattern: "0 6 * * 0" }, // Sundays 06:00 UTC
      jobId: "rotate-pool:weekly",
    }
  );
}

/** Daily: numbers of customers who left (CAL-246). Hourly: deleted customers' calls at Vapi (CAL-121). */
export async function scheduleLeftNumbers(): Promise<void> {
  await numbersQueue.add("find-left", {}, { repeat: { pattern: "30 5 * * *" }, jobId: "find-left-daily" });
  await numbersQueue.add("erase-calls", {}, { repeat: { pattern: "15 * * * *" }, jobId: "erase-calls-hourly" });
}

/**
 * Wave F6 — daily reputation scan (4am UTC), independent of pool mode.
 */
export async function scheduleDailyReputationScan(): Promise<void> {
  await numbersQueue.add(
    "reputation-scan",
    {},
    {
      repeat: { pattern: "0 4 * * *" },
      jobId: "reputation-scan:daily",
    },
  );
}
