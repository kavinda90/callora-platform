/**
 * CAL-081 — every minute: claims nobody settled become unknown, and campaigns
 * that nothing is working on stop saying RUNNING. It starts nothing.
 *
 * A plain timer, not a BullMQ repeat job: those vanish with Redis, and a long
 * campaign can block them.
 */
import { expireClaims, findBlockedOrgs, prisma, reportError, stopping } from "@callora/shared";
import { stopRun } from "../lib/campaignRun.js";
import { callQueue } from "../lib/queue.js";
import { pauseCampaign } from "./campaignWorker.js";

const INTERVAL_MS = 60_000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;
/** A campaign this fresh may not have its job queued yet. */
const SETTLE_MS = 60_000;

interface RunningCampaign {
  id: string;
  organizationId: string;
  jobId: string | null;
  updatedAt: Date;
}

const report = (err: unknown) => reportError("job", "campaign-service", err);

/** A job that is missing, failed or completed will not work on the campaign again. */
async function isDead(jobId: string): Promise<boolean> {
  const job = await callQueue.getJob(jobId);
  if (!job) return true;
  return ["completed", "failed", "unknown"].includes(await job.getState());
}

async function sweepCampaigns(): Promise<void> {
  // Without a job id there is no run: the `__outreach__` stub campaign.
  const running: RunningCampaign[] = await prisma.campaign.findMany({
    where: { status: "RUNNING", jobId: { not: null } },
    select: { id: true, organizationId: true, jobId: true, updatedAt: true },
  });
  if (!running.length) return;

  // Paused, so that nothing of theirs starts by itself when they pay (CAL-124).
  let blocked: Set<string> = new Set();
  try {
    blocked = await findBlockedOrgs([...new Set(running.map((c) => c.organizationId))]);
  } catch (err) {
    report(err);
  }

  for (const c of running) {
    try {
      if (blocked.has(c.organizationId)) {
        await pauseCampaign(c.id, c.organizationId, true);
      } else if (c.jobId && Date.now() - c.updatedAt.getTime() >= SETTLE_MS && (await isDead(c.jobId))) {
        await stopRun(c.id, c.organizationId, c.jobId);
      }
    } catch (err) {
      report(err);
    }
  }
}

export async function sweep(): Promise<void> {
  // Each half runs even if the other fails.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await sweepCampaigns().catch(report);
}

export function startSweep(): void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopping.aborted) return;
    busy = true;
    void sweep().finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
}
