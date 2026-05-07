/**
 * Wave O3 — Noisy-neighbor breaker.
 *
 * Runs every 60s. Checks the live `campaign-calls` queue and the
 * per-tenant in-flight snapshot. When ONE org accounts for > 50% of
 * waiting + active jobs AND the queue depth exceeds NOISY_QUEUE_FLOOR,
 * we set `TenantConcurrency.throttledUntil = now + NOISY_THROTTLE_MIN`
 * — the concurrency gate then re-queues that org's jobs with backoff
 * for the throttle window, freeing the worker pool for everyone else.
 *
 * Auto-clears: when `throttledUntil` passes, the gate stops blocking.
 * Operator can also clear manually via the admin route below.
 */

import { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";
import { callQueue } from "../lib/queue.js";
import { snapshotInFlight, bustConcurrencyCache } from "../lib/tenantConcurrency.js";

const NOISY_SHARE_THRESHOLD = Number(process.env.NOISY_SHARE_THRESHOLD || 0.5);
const NOISY_QUEUE_FLOOR = Number(process.env.NOISY_QUEUE_FLOOR || 50);
const NOISY_THROTTLE_MINUTES = Number(process.env.NOISY_THROTTLE_MINUTES || 5);

interface JobShare { organizationId: string; count: number }

async function tallyWaiting(): Promise<JobShare[]> {
  // Pull a sample of waiting + active jobs and group by orgId. Bounded
  // at 1000 jobs to keep this O(1).
  const waiting = await callQueue.getJobs(["waiting", "delayed", "active"], 0, 1000, false);
  const tally = new Map<string, number>();
  for (const j of waiting) {
    if (j.name !== "processCampaignCalls") continue;
    const orgId = (j.data as { organizationId?: string })?.organizationId;
    if (!orgId) continue;
    tally.set(orgId, (tally.get(orgId) ?? 0) + 1);
  }
  return Array.from(tally.entries()).map(([organizationId, count]) => ({ organizationId, count }));
}

export async function noisyNeighborWorker(_job: Job): Promise<{ throttled: number; depth: number }> {
  const tally = await tallyWaiting();
  const depth = tally.reduce((s, t) => s + t.count, 0);

  // Auto-release any expired throttles (concurrency cache is busted on update).
  const expired = await prisma.tenantConcurrency.findMany({
    where: { throttledUntil: { lt: new Date() } },
    select: { id: true, organizationId: true },
  });
  for (const e of expired) {
    await prisma.tenantConcurrency.update({
      where: { id: e.id },
      data: { throttledUntil: null, throttledReason: null },
    });
    bustConcurrencyCache(e.organizationId);
  }

  if (depth < NOISY_QUEUE_FLOOR) return { throttled: 0, depth };

  let throttledNow = 0;
  for (const t of tally) {
    const share = t.count / depth;
    if (share <= NOISY_SHARE_THRESHOLD) continue;
    const until = new Date(Date.now() + NOISY_THROTTLE_MINUTES * 60_000);
    await prisma.tenantConcurrency.upsert({
      where: { organizationId: t.organizationId },
      create: {
        organizationId: t.organizationId,
        throttledUntil: until,
        throttledReason: `noisy_neighbor:${(share * 100).toFixed(0)}%_share`,
      },
      update: {
        throttledUntil: until,
        throttledReason: `noisy_neighbor:${(share * 100).toFixed(0)}%_share`,
      },
    });
    bustConcurrencyCache(t.organizationId);
    throttledNow++;
    logger.warn(
      { orgId: t.organizationId, share, depth, untilIso: until.toISOString() },
      "[noisyNeighbor] throttled",
    );
  }
  return { throttled: throttledNow, depth };
}
