/**
 * CAL-081 — one run of a call campaign: how it starts, and how it is stopped.
 *
 * `Campaign.jobId` names the current run. A worker, or a claim in
 * calling-service, that carries any other id does nothing.
 */
import { randomUUID } from "node:crypto";
import { giveUp, prisma } from "@callora/shared";
import { callQueue } from "./queue.js";

/** Statuses from which a campaign lead may be dialled. */
export const WAITING_STATUSES: string[] = ["NEW", "PENDING_RETRY", "PENDING_FOLLOWUP"];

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
}

/** Null: the campaign is already running, so nothing was queued. */
export async function startCampaignRun(
  campaignId: string,
  organizationId: string,
  leads: { id: string; callAttempts: number }[],
): Promise<string | null> {
  const jobId = randomUUID();
  // Compare-and-set first: of two clicks only one gets to queue a job.
  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, status: { notIn: ["RUNNING", "CALLING"] } },
    data: { status: "RUNNING", jobId },
  });
  if (count === 0) return null;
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
export async function stopRun(campaignId: string, organizationId: string, jobId: string): Promise<void> {
  await prisma.campaign.updateMany({
    where: { id: campaignId, organizationId, jobId, status: "RUNNING" },
    data: { status: "STOPPED" },
  });
}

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
