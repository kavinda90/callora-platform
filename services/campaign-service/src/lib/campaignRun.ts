/**
 * CAL-081 — one run of a call campaign: how it starts, and how it is stopped.
 *
 * `Campaign.jobId` names the current run. A worker, or a claim in
 * calling-service, that carries any other id does nothing.
 */
import { randomUUID } from "node:crypto";
import { giveUp, prisma } from "@callora/shared";
import { callQueue } from "./queue.js";
import { recordRun, type RunStopAction } from "./stopReason.js";

/** A call put off for the calling window or the best time. Dialable once due. */
export const POSTPONED = "PENDING_CALL_WINDOW";

/** Statuses of a lead whose call is still to be made: results are never written over them. */
export const WAITING_STATUSES: string[] = ["NEW", "PENDING_RETRY", "PENDING_FOLLOWUP", POSTPONED];

/**
 * May be dialled now: a lead scheduled for later waits for its time. A postponed
 * lead without a time never may. The claim in calling-service has the same rule.
 */
export function isWaiting(lead: { status: string; nextCallAt: Date | null; followUpAt: Date | null }): boolean {
  if (!WAITING_STATUSES.includes(lead.status)) return false;
  if (lead.status === "NEW") return true;
  const due = lead.status === "PENDING_FOLLOWUP" ? lead.followUpAt : lead.nextCallAt;
  return due ? due.getTime() <= Date.now() : lead.status !== POSTPONED;
}

/** The query for the leads that Start calls. */
export const startable = () => ({
  OR: [
    { status: "NEW" },
    { status: "PENDING_RETRY", nextCallAt: null },
    { status: { in: ["PENDING_RETRY", POSTPONED] }, nextCallAt: { lte: new Date() } },
  ],
});

/** The query for the postponed leads that are due. */
export const duePostponed = () => ({ status: POSTPONED, nextCallAt: { lte: new Date() } });

/** What the start of a run takes from the spend cap. Each call takes its own. */
export const RUN_RESERVATION_CENTS = Number(process.env.SPEND_CAP_CAMPAIGN_RUN_CENTS) || 100;

export interface CampaignCallJobData {
  campaignId: string;
  organizationId: string;
  leadIds: string[];
  /**
   * Each lead's `callAttempts` when the run was made, in the order of `leadIds`.
   * A rerun or a late copy carries the old number and is refused. Absent on jobs
   * queued before CAL-081.
   */
  attempts?: number[];
  /** Rounds in a row that handled no lead. */
  emptyRounds?: number;
  /** Calls in a row that Vapi refused for good, before the job was put back (CAL-307). */
  refused?: number;
}

/** Null: the campaign is running, or not in `from`, so nothing was queued. */
export async function startCampaignRun(
  campaignId: string,
  organizationId: string,
  leads: { id: string; callAttempts: number }[],
  /** Given by the sweep: a cancel since it read the campaign then wins. */
  from?: "COMPLETED",
): Promise<string | null> {
  const jobId = randomUUID();
  // Compare-and-set first: of two clicks only one gets to queue a job.
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, status: from ?? { notIn: ["RUNNING", "CALLING"] } },
    data: { status: "RUNNING", jobId },
  });
  if (count === 0) return null;
  await recordRun(campaignId, organizationId, "CAMPAIGN_RUN_STARTED");
  const data: CampaignCallJobData = {
    campaignId,
    organizationId,
    leadIds: leads.map((l) => l.id),
    attempts: leads.map((l) => l.callAttempts),
  };
  try {
    await callQueue.add("processCampaignCalls", data, { jobId });
  } catch (err) {
    await stopRun(campaignId, organizationId, jobId);
    throw err;
  }
  return jobId;
}

/** STOPPED, but only while this run is still the current one. */
export async function stopRun(
  campaignId: string,
  organizationId: string,
  jobId: string,
  action: RunStopAction = "WORK_STOPPED_INTERRUPTED",
): Promise<void> {
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, jobId, status: "RUNNING" },
    data: { status: "STOPPED" },
  });
  if (count > 0) await recordRun(campaignId, organizationId, action);
}

/** The request never reached the other service. */
export const NOT_CONNECTED = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
];

/**
 * Cuts a request to another service when a shutdown can't wait any longer. A
 * listener per request: handing `giveUp` to every fetch piles listeners up.
 */
export async function untilGiveUp<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cut = new AbortController();
  const abort = () => cut.abort();
  if (giveUp.aborted) abort();
  giveUp.addEventListener("abort", abort, { once: true });
  try {
    return await request(cut.signal);
  } finally {
    giveUp.removeEventListener("abort", abort);
  }
}
