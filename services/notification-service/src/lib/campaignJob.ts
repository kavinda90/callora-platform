/**
 * CAL-169 — the one job of a campaign's run. It only says "look now": the row says
 * what is due. A job queued before this has no `run`, and does nothing.
 */
export interface DispatchJobData {
  campaignId: string;
  organizationId: string;
  /** When this run began, in ms. Someone refused during the run isn't asked again in it. */
  run: number;
  /** A scheduled start, in ms. The job does nothing once the row's date differs. */
  scheduledAt?: number;
  /**
   * Where the next turn of this run goes on (CAL-192). `failed`: whole batches in
   * a row not sent. `sent`: the turn ended with a good batch. `owed`: someone
   * refused in an earlier run is waiting; `again`: it is their turn (CAL-190).
   */
  next?: { after: string; underWay: boolean; failed: number; sent: boolean; owed: boolean; again: boolean };
}

export const dispatchJobId = (data: DispatchJobData) => `dispatch-${data.campaignId}-${data.run}`;

/** Whether this queued job will still do something for the campaign. */
export function servesCampaign(
  data: Partial<DispatchJobData> | undefined,
  campaign: { id: string; organizationId: string; status: string; scheduledAt?: Date | null },
): boolean {
  if (typeof data?.run !== "number") return false;
  if (data.campaignId !== campaign.id || data.organizationId !== campaign.organizationId) return false;
  // A run that starts at once serves no campaign that is waiting for its date.
  if (data.scheduledAt === undefined) return campaign.status === "SENDING";
  return data.scheduledAt === campaign.scheduledAt?.getTime();
}
