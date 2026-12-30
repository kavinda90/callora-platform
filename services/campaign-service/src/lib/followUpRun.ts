/**
 * CAL-164 — one press of "Run follow-ups": starts the calls that are due and
 * writes no result. The Vapi webhook brings those, as for a campaign's calls.
 */
import { prisma, stopping } from "@callora/shared";
import { MAX_REFUSED, placeCall } from "../workers/campaignWorker.js";
import { callStates, isWithinAllowedWindow } from "./callWindow.js";

export interface FollowUpProgress {
  /** Calls started. */
  processed: number;
  /** Due, but not now: outside the calling hours where the lead is. Still due later. */
  outsideHours: number;
  /** Tried, but not called: refused, already being called, or it failed. */
  notCalled: number;
  /** Why the rest was not tried; it is still due. */
  stopped: "cancelled" | "shutdown" | "blocked" | "quota" | "unavailable" | "refused" | "not_set_up" | null;
}

/**
 * The leads that are due, for the count on the page and for the run. Not those on
 * the customer's own blacklist, which Start and the sweep leave out too.
 */
export async function dueFollowUps(campaignId: string, organizationId: string) {
  const blacklist = await prisma.blacklist.findMany({ where: { organizationId }, select: { phoneNumber: true } });
  const now = new Date();
  const base = {
    campaignId,
    organizationId,
    deletedAt: null,
    phone: { not: null, notIn: ["", ...blacklist.map((b: { phoneNumber: string }) => b.phoneNumber)] },
  };
  return {
    retries: { ...base, status: "PENDING_RETRY", nextCallAt: { lte: now } },
    followUps: { ...base, status: "PENDING_FOLLOWUP", followUpAt: { lte: now } },
  };
}

/** `progress` is kept up to date, for an answer before the run ends. */
export async function runFollowUps(
  campaign: { id: string; organizationId: string; status: string; organization: Parameters<typeof placeCall>[4] },
  progress: FollowUpProgress,
): Promise<void> {
  const { id: campaignId, organizationId } = campaign;
  const due = await dueFollowUps(campaignId, organizationId);
  const leads = [
    ...(await prisma.lead.findMany({ where: due.retries })),
    ...(await prisma.lead.findMany({ where: due.followUps })),
  ];

  let refused = 0;
  for (const lead of leads) {
    // A shutdown starts no new call (CAL-081).
    if (stopping.aborted) {
      progress.stopped = "shutdown";
      return;
    }
    // Nor does a cancel during this run. One from before it doesn't count:
    // follow-ups of a cancelled campaign are started by hand.
    const current = await prisma.campaign.findFirst({
      where: { id: campaignId, organizationId },
      select: { status: true },
    });
    if (!current || (current.status === "CANCELLED" && campaign.status !== "CANCELLED")) {
      progress.stopped = "cancelled";
      return;
    }
    if (!lead.phone) continue;
    // The lead stays as it is: postponing it would let the sweep call it by itself.
    if (!isWithinAllowedWindow(callStates(lead.phone, lead.state))) {
      progress.outsideHours++;
      continue;
    }

    let outcome: Awaited<ReturnType<typeof placeCall>>;
    try {
      // The attempt number makes a second request for the same step get a 409.
      outcome = await placeCall(lead, lead.phone, lead.callAttempts, undefined, campaign.organization);
    } catch (err) {
      // A lost answer. If the call was made, the claim has taken the lead off the due list.
      console.error(`[followUpRun] lead ${lead.id} left as it is: ${(err as Error)?.name}`);
      progress.notCalled++;
      continue;
    }
    if (outcome === "called") {
      progress.processed++;
      refused = 0;
    }
    if (outcome === "refused" && ++refused >= MAX_REFUSED) {
      progress.notCalled++;
      progress.stopped = "refused";
      return;
    }
    if (outcome === "blocked" || outcome === "quota" || outcome === "trial_cap" || outcome === "spend_cap") {
      progress.stopped = outcome === "blocked" ? "blocked" : "quota";
      return;
    }
    if (outcome === "unavailable" || outcome === "busy" || outcome === "key_unavailable" || outcome === "not_set_up") {
      progress.stopped = outcome === "not_set_up" ? "not_set_up" : "unavailable";
      return;
    }
    if (outcome !== "called") progress.notCalled++;
  }
}
