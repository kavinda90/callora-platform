/**
 * CAL-081 — every minute: claims nobody settled become unknown, campaigns that
 * nothing is working on stop saying RUNNING, and postponed calls that are due
 * get a run. The only thing it starts is that run, for a COMPLETED campaign.
 *
 * A plain timer, not a BullMQ repeat job: those vanish with Redis, and a long
 * campaign can block them.
 */
import { expireClaims, findBlockedOrgs, prisma, reportError, stopping, internalHeaders } from "@callora/shared";
import { RUN_RESERVATION_CENTS, duePostponed, startCampaignRun, stopRun } from "../lib/campaignRun.js";
import { callQueue } from "../lib/queue.js";
import { pauseCampaign } from "./campaignWorker.js";

const INTERVAL_MS = 60_000;
/** Must exceed the vendor timeout. */
const CLAIM_EXPIRY_MS = 120_000;
/** A campaign this fresh may not have its job queued yet. */
const SETTLE_MS = 60_000;
/** Bounds for the postponed calls: campaigns per query, leads per run. */
const CAMPAIGN_BATCH = 100;
const LEADS_PER_RUN = 500;
/** Older than this, a postponed call waits for someone to press Start. */
const MAX_OVERDUE_MS = 7 * 24 * 60 * 60 * 1000;
const BILLING_SERVICE_URL = process.env.BILLING_SERVICE_URL || "http://billing-service:4006";
/** System campaigns, which are never run. */
const SYSTEM_CAMPAIGNS = ["__outreach__", "__DEMO__"];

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
        await pauseCampaign(c.id, c.organizationId, "WORK_PAUSED_ORG_BLOCKED");
      } else if (c.jobId && Date.now() - c.updatedAt.getTime() >= SETTLE_MS && (await isDead(c.jobId))) {
        await stopRun(c.id, c.organizationId, c.jobId);
      }
    } catch (err) {
      report(err);
    }
  }
}

const dueForSweep = () => {
  const { status, nextCallAt } = duePostponed();
  return { status, nextCallAt: { ...nextCallAt, gte: new Date(Date.now() - MAX_OVERDUE_MS) } };
};

/**
 * As when someone presses Start (routes/campaigns.ts).
 * No answer means no: nobody is waiting, and the next sweep asks again.
 */
async function withinSpendCap(organizationId: string): Promise<boolean> {
  const res = await fetch(`${BILLING_SERVICE_URL}/internal/spend-cap/check`, {
    method: "POST",
    headers: internalHeaders(),
    body: JSON.stringify({ orgId: organizationId, costCents: RUN_RESERVATION_CENTS, action: "campaign-run" }),
    signal: AbortSignal.timeout(5_000),
  });
  if (res.ok) return true;
  if (res.status === 402) return false;
  throw new Error(`spend-cap check answered ${res.status}`);
}

/** A run of the due leads only. NEW and retry leads wait for Start. */
async function startPostponed(campaignId: string, organizationId: string): Promise<void> {
  const blacklist: { phoneNumber: string }[] = await prisma.blacklist.findMany({
    where: { organizationId },
    select: { phoneNumber: true },
  });
  // Filtered in the query, so that leads Start would drop can't fill the run.
  const leads = await prisma.lead.findMany({
    where: {
      campaignId,
      organizationId,
      ...dueForSweep(),
      deletedAt: null,
      phone: { not: null, notIn: ["", ...blacklist.map((b) => b.phoneNumber)] },
    },
    select: { id: true, callAttempts: true },
    orderBy: { nextCallAt: "asc" },
    take: LEADS_PER_RUN,
  });
  if (!leads.length || !(await withinSpendCap(organizationId))) return;
  // The rest follow once this run has completed.
  await startCampaignRun(campaignId, organizationId, leads, "COMPLETED");
}

/**
 * Only COMPLETED campaigns: a cancelled, paused, stopped or failed one is never
 * started. A blocked organisation's is paused instead, so that nothing starts by
 * itself when they pay (CAL-124).
 */
async function sweepPostponed(): Promise<void> {
  let after = "";
  while (!stopping.aborted) {
    const campaigns: { id: string; organizationId: string }[] = await prisma.campaign.findMany({
      where: {
        id: { gt: after },
        status: "COMPLETED",
        deletedAt: null,
        name: { notIn: SYSTEM_CAMPAIGNS },
        leads: { some: { ...dueForSweep(), deletedAt: null } },
      },
      select: { id: true, organizationId: true },
      orderBy: { id: "asc" },
      take: CAMPAIGN_BATCH,
    });
    if (!campaigns.length) return;
    after = campaigns[campaigns.length - 1].id;

    const ids = [...new Set(campaigns.map((c) => c.organizationId))];
    const blocked = await findBlockedOrgs(ids);
    const paying: { id: string }[] = await prisma.organization.findMany({
      where: { id: { in: ids }, status: { in: ["ACTIVE", "TRIAL"] }, gdprDeletedAt: null },
      select: { id: true },
    });
    const active = new Set(paying.map((o) => o.id));

    for (const c of campaigns) {
      try {
        if (blocked.has(c.organizationId)) {
          // Not for the lead of another customer that an old wrong link brings here (CAL-120).
          const own = await prisma.lead.findFirst({
            where: { campaignId: c.id, organizationId: c.organizationId, ...dueForSweep(), deletedAt: null },
            select: { id: true },
          });
          if (own) await pauseCampaign(c.id, c.organizationId, "WORK_PAUSED_ORG_BLOCKED", undefined, "COMPLETED");
        } else if (active.has(c.organizationId)) {
          await startPostponed(c.id, c.organizationId);
        }
      } catch (err) {
        report(err);
      }
    }
    if (campaigns.length < CAMPAIGN_BATCH) return;
  }
}

export async function sweep(): Promise<void> {
  // Each part runs even if another fails.
  await expireClaims(CLAIM_EXPIRY_MS).catch(report);
  await sweepCampaigns().catch(report);
  await sweepPostponed().catch(report);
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
