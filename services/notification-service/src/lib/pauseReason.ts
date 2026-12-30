/**
 * Why Callora paused a sequence or an email campaign, in words for the customer
 * (CAL-227). The audit log knows: each such pause writes a row.
 */
import { prisma, logger } from "@callora/shared";
import type { PauseAction } from "./pauseBlockedOrgs.js";

const REASONS: Record<PauseAction, string> = {
  WORK_PAUSED_ORG_BLOCKED: "Callora paused this because your account couldn't send at that time. Check your billing, then press Resume.",
  WORK_PAUSED_COLD_EMAIL_OFF: "Callora paused this because sending these emails isn't available yet.",
  WORK_PAUSED_EMAIL_OFF: "Callora paused this because sending these emails isn't available yet.",
  WORK_PAUSED_TRIAL_CALL_CAP: "Callora paused this because your trial's calls are used up. Choose a plan, then press Resume.",
  WORK_PAUSED_CALLER_NOT_SET_UP: "Callora paused this because your company name or your AI caller's script is missing or unfinished. Complete it under Settings, then press Resume.",
  WORK_PAUSED_EMAIL_JOB_LOST: "Callora paused this because sending stopped unexpectedly. Press Resume to go on. Nobody gets the same email twice.",
  WORK_PAUSED_EMAIL_QUOTA: "Callora paused this because your plan's emails for this month are used up. Upgrade, or press Resume next month.",
  WORK_PAUSED_CALL_QUOTA: "Callora paused this because your plan's calls or call minutes for this month are used up. Upgrade, or press Resume next month.",
  WORK_PAUSED_CALLS_REFUSED: "Callora paused this because several calls in a row were refused. Those people get nothing more from this sequence. Check the phone numbers and your AI caller's settings, then press Resume. If it happens again, contact us.",
  WORK_PAUSED_SPEND_CAP: "Callora paused this because your spending limit was reached. Wait until it starts again, then press Resume, or contact us to raise it.",
  WORK_PAUSED_EMAIL_TOO_LARGE: "Callora paused this because the finished email is too large. Shorten it, then press Resume.",
  WORK_PAUSED_EMAIL_SEND_FAILED: "Callora paused this because the emails couldn't be sent. Press Resume later. If it happens again, contact us.",
  WORK_PAUSED_SPAM_CHECK: "Callora paused this because an email looked like spam. The cause can be the subject, the text or what your list says about a person. Change it, then press Resume.",
  WORK_PAUSED_SENDER_DOMAIN: "Callora paused this because your sender domain can't be used. Check the domain's settings, then press Resume.",
  WORK_PAUSED_POOL_CLOSED: "Callora paused this because no shared sender can be used for your account at the moment. Add your own sender domain, or contact us.",
};

/** What the customer did themselves. After one of these, an older reason is out of date. */
const OWN = {
  ColdSequence: ["COLD_SEQUENCE_LAUNCH", "COLD_SEQUENCE_PAUSE", "COLD_SEQUENCE_RESUME"],
  OutreachSequence: ["OUTREACH_SEQUENCE_LAUNCH", "OUTREACH_SEQUENCE_PAUSE", "OUTREACH_SEQUENCE_RESUME"],
  EmailCampaign: ["EMAIL_CAMPAIGN_SEND", "EMAIL_CAMPAIGN_SCHEDULE", "EMAIL_CAMPAIGN_PAUSE", "EMAIL_CAMPAIGN_RESUME"],
};

/** Null if it isn't paused, the customer paused it, or we can't tell. Never throws. */
export async function pauseReason(
  entity: keyof typeof OWN,
  row: { id: string; organizationId: string; status: string },
): Promise<string | null> {
  if (row.status !== "PAUSED") return null;
  try {
    const last = await prisma.auditLog.findFirst({
      where: {
        entity,
        entityId: row.id,
        organizationId: row.organizationId,
        OR: [{ action: { startsWith: "WORK_PAUSED_" } }, { action: { in: OWN[entity] } }],
      },
      orderBy: { createdAt: "desc" },
      select: { action: true },
    });
    return REASONS[last?.action as PauseAction] ?? null;
  } catch (err) {
    logger.warn({ entity, id: row.id, err: (err as Error)?.name }, "[pause] reason not read");
    return null;
  }
}

/** Why a step of a running or finished sequence can't be changed. */
export const STEPS_LOCKED = "Pause the sequence first, then change its steps. A finished sequence can't be changed.";
