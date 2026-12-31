/**
 * CAL-167 — why Callora paused or stopped a call campaign, in words for the
 * customer. Every start, pause and stop writes one audit row; the newest one counts.
 */
import { logger, prisma, reportError } from "@callora/shared";

const REASONS = {
  WORK_PAUSED_ORG_BLOCKED: "Callora paused this because your account couldn't make calls at that time. Check your billing, then press Start.",
  WORK_PAUSED_CALL_QUOTA: "Callora paused this because your plan's calls or call minutes for this month are used up. Upgrade, or press Start next month.",
  WORK_PAUSED_TRIAL_CALL_CAP: "Callora paused this because your trial's calls are used up. Choose a plan, then press Start.",
  WORK_PAUSED_CALLER_NOT_SET_UP: "Callora paused this because your company name or your AI caller's script is missing or unfinished. Complete it under Settings, then press Start.",
  WORK_PAUSED_SPEND_CAP: "Callora paused this because your spending limit was reached. Wait until it starts again, then press Start, or contact us to raise it.",
  WORK_PAUSED_NO_PLAN: "Callora paused this because your account has no plan. Choose a plan, then press Start.",
  WORK_PAUSED_CHECK_FAILED: "Callora paused this because your plan couldn't be checked. Press Start to continue.",
  WORK_PAUSED_CALLING_OFF: "Callora paused this because calling isn't available at the moment. Press Start later. If it happens again, contact us.",
  WORK_PAUSED_CALLS_REFUSED: "Callora paused this because several calls in a row were refused. Those leads are marked as failed and won't be called again. Check the other leads' phone numbers and your AI caller's settings, then press Start. If it happens again, contact us.",
  WORK_STOPPED_NO_NUMBER: "Callora stopped this because there was no phone number to call from. Check your phone number, then press Start.",
  WORK_STOPPED_UNAVAILABLE: "Callora stopped this because calls couldn't be made for a while. Press Start to continue. If it happens again, contact us.",
  WORK_STOPPED_LEADS_LEFT: "Callora stopped this because some leads couldn't be called, even after several tries. The others are done. Press Start to try again. If it happens again, check those leads' details or remove them.",
  WORK_STOPPED_INTERRUPTED: "This stopped before finishing. Press Start to continue.",
} as const;

export type StopAction = keyof typeof REASONS;

/** A new run: an older reason is out of date, even if the next one can't be recorded. */
const STARTED = "CAMPAIGN_RUN_STARTED";
export type PauseAction = Extract<StopAction, `WORK_PAUSED_${string}`>;
export type RunStopAction = Extract<StopAction, `WORK_STOPPED_${string}`>;

/** Call it only after the status was really changed. Never throws: the change stands without it. */
export async function recordRun(campaignId: string, organizationId: string, action: StopAction | typeof STARTED): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "campaign-worker",
        organizationId,
        targetOrganizationId: organizationId,
        action,
        entity: "Campaign",
        entityId: campaignId,
      },
    });
  } catch (err) {
    reportError("job", "campaign-service", err);
  }
}

/** Why `assertWithinQuota` refused. Any other error means that nothing was checked. */
export function quotaPause(err: unknown): PauseAction {
  const { name, status, blocked, trial } = (err ?? {}) as { name?: unknown; status?: unknown; blocked?: unknown; trial?: unknown };
  if (blocked === true) return "WORK_PAUSED_ORG_BLOCKED";
  if (name !== "QuotaError") return "WORK_PAUSED_CHECK_FAILED";
  if (trial === true) return "WORK_PAUSED_TRIAL_CALL_CAP";
  return status === 402 ? "WORK_PAUSED_NO_PLAN" : "WORK_PAUSED_CALL_QUOTA";
}

/** Null if the campaign isn't paused or stopped, or if we can't tell. Never throws. */
export async function stopReason(campaign: {
  id: string;
  organizationId: string;
  status: string;
}): Promise<string | null> {
  const startsWith = { PAUSED_QUOTA: "WORK_PAUSED_", STOPPED: "WORK_STOPPED_" }[campaign.status];
  if (!startsWith) return null;
  try {
    const last = await prisma.auditLog.findFirst({
      where: {
        entity: "Campaign",
        entityId: campaign.id,
        organizationId: campaign.organizationId,
        OR: [{ action: { startsWith } }, { action: STARTED }],
      },
      orderBy: { createdAt: "desc" },
      select: { action: true },
    });
    return REASONS[last?.action as StopAction] ?? null;
  } catch (err) {
    logger.warn({ campaignId: campaign.id, err: (err as Error)?.name }, "[campaign] stop reason not read");
    return null;
  }
}
