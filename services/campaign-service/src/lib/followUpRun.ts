/**
 * CAL-164 — one press of "Run follow-ups": starts the calls that are due and
 * writes no result. The Vapi webhook brings those, as for a campaign's calls.
 */
import { prisma, stopping } from "@callora/shared";
import { placeCall } from "../workers/campaignWorker.js";
import { inferStateFromAreaCode, isWithinAllowedWindow } from "./callWindow.js";

export interface FollowUpProgress {
  /** Calls started. */
  processed: number;
  /** Due, but not now: outside the calling hours where the lead is. Still due later. */
  outsideHours: number;
  /** Why the rest was not tried; it is still due. */
  stopped: "cancelled" | "shutdown" | "blocked" | "quota" | "unavailable" | null;
}

/** The same leads as `GET /:id/followups/pending` counts. */
const dueFollowUps = (campaignId: string, organizationId: string) => {
  const now = new Date();
  return {
    campaignId,
    organizationId,
    OR: [
      { status: "PENDING_RETRY", nextCallAt: { lte: now } },
      { status: "PENDING_FOLLOWUP", followUpAt: { lte: now } },
    ],
  };
};

/** `progress` is kept up to date, for an answer before the run ends. */
export async function runFollowUps(
  campaign: { id: string; organizationId: string; status: string; organization: Parameters<typeof placeCall>[4] },
  progress: FollowUpProgress,
): Promise<void> {
  const { id: campaignId, organizationId } = campaign;
  const leads = await prisma.lead.findMany({ where: dueFollowUps(campaignId, organizationId) });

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
    if (!isWithinAllowedWindow(lead.state ?? inferStateFromAreaCode(lead.phone) ?? null)) {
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
      continue;
    }
    if (outcome === "called") progress.processed++;
    if (outcome === "blocked" || outcome === "quota") {
      progress.stopped = outcome;
      return;
    }
    if (outcome === "unavailable" || outcome === "key_unavailable") {
      progress.stopped = "unavailable";
      return;
    }
  }
}
