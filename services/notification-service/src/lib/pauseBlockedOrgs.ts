/**
 * Stops what an overdue, suspended, cancelled or deleted organisation has
 * running (CAL-124). Nothing here starts again by itself: the user resumes it.
 *
 * Each pause filters by organisation and by current state, and writes an audit
 * row only when it changed something, so two callers at once write one. The
 * sequence pauses are also used while cold email is off (lib/coldSending.ts).
 */
import { prisma, findBlockedOrgs, logger } from "@callora/shared";

/** The hidden helper sequences of `coldSendAdhoc`. They have no page to resume them from. */
export const SHADOW_NAME = "__outreach_shadow__";

export type PauseAction =
  | "WORK_PAUSED_ORG_BLOCKED"
  | "WORK_PAUSED_COLD_EMAIL_OFF"
  | "WORK_PAUSED_TRIAL_CALL_CAP"
  | "WORK_PAUSED_CALLER_NOT_SET_UP"
  | "WORK_PAUSED_CALL_QUOTA"
  | "WORK_PAUSED_CALLS_REFUSED"
  | "WORK_PAUSED_EMAIL_OFF"
  | "WORK_PAUSED_EMAIL_JOB_LOST"
  | "WORK_PAUSED_EMAIL_QUOTA"
  | "WORK_PAUSED_SPEND_CAP"
  | "WORK_PAUSED_EMAIL_TOO_LARGE"
  | "WORK_PAUSED_EMAIL_SEND_FAILED"
  | "WORK_PAUSED_SPAM_CHECK"
  | "WORK_PAUSED_SENDER_DOMAIN"
  | "WORK_PAUSED_POOL_CLOSED";

async function audit(
  organizationId: string,
  entity: string,
  entityId: string | null,
  metadata?: { count: number },
  action: PauseAction = "WORK_PAUSED_ORG_BLOCKED",
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "system",
        organizationId,
        targetOrganizationId: organizationId,
        action,
        entity,
        entityId,
        metadata,
      },
    });
  } catch (err) {
    // The work is paused already; a failed audit row must not undo or repeat that.
    logger.error(
      { organizationId, entity, entityId, action, err: (err as Error)?.name },
      "[pause] audit write failed",
    );
  }
}

export async function pauseColdSequence(
  organizationId: string,
  id: string,
  action?: PauseAction,
): Promise<void> {
  const { count } = await prisma.coldSequence.updateMany({
    where: { id, organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "ColdSequence", id, undefined, action);
}

export async function pauseOutreachSequence(
  organizationId: string,
  id: string,
  action?: PauseAction,
): Promise<void> {
  const { count } = await prisma.outreachSequence.updateMany({
    where: { id, organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "OutreachSequence", id, undefined, action);
}

export async function pauseEmailCampaign(
  organizationId: string,
  id: string,
  from: Array<"SENDING" | "SCHEDULED">,
  action?: PauseAction,
  /** Leaves a campaign alone that changed after this. */
  unchangedSince?: Date,
): Promise<void> {
  const { count } = await prisma.emailCampaign.updateMany({
    where: { id, organizationId, status: { in: from }, updatedAt: unchangedSince && { lte: unchangedSince } },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "EmailCampaign", id, undefined, action);
}

/** All running automations of the organisation at once, with one audit row. */
export async function pauseAutomationRuns(organizationId: string, action?: PauseAction): Promise<void> {
  const { count } = await prisma.emailAutomationRun.updateMany({
    where: { organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "EmailAutomationRun", null, { count }, action);
}

/** Switches off every active automation of the organisation, with one audit row. */
export async function deactivateAutomations(organizationId: string, action: PauseAction): Promise<void> {
  const { count } = await prisma.emailAutomation.updateMany({
    where: { organizationId, active: true },
    data: { active: false },
  });
  if (count) await audit(organizationId, "EmailAutomation", null, { count }, action);
}

/**
 * Run before a tick looks for due rows, so that blocked organisations neither
 * send nor fill the batch. Work with nothing due yet is paused too. Throws if
 * anything can't be read or written, so the tick ends without sending.
 */
export async function pauseBlockedOrgs(): Promise<void> {
  const cold = await prisma.coldSequence.findMany({
    where: { status: "RUNNING", name: { not: SHADOW_NAME } },
    select: { id: true, organizationId: true },
  });
  const outreach = await prisma.outreachSequence.findMany({
    where: { status: "RUNNING" },
    select: { id: true, organizationId: true },
  });
  const campaigns = await prisma.emailCampaign.findMany({
    where: { status: { in: ["SENDING", "SCHEDULED"] } },
    select: { id: true, organizationId: true },
  });
  const runs = await prisma.emailAutomationRun.findMany({
    where: { status: "RUNNING" },
    select: { organizationId: true },
    distinct: ["organizationId"],
  });

  const blocked = await findBlockedOrgs([
    ...new Set<string>(
      [...cold, ...outreach, ...campaigns, ...runs].map(
        (r: { organizationId: string }) => r.organizationId,
      ),
    ),
  ]);
  if (!blocked.size) return;

  for (const s of cold) {
    if (blocked.has(s.organizationId)) await pauseColdSequence(s.organizationId, s.id);
  }
  for (const s of outreach) {
    if (blocked.has(s.organizationId)) await pauseOutreachSequence(s.organizationId, s.id);
  }
  for (const c of campaigns) {
    if (blocked.has(c.organizationId)) {
      await pauseEmailCampaign(c.organizationId, c.id, ["SENDING", "SCHEDULED"]);
    }
  }
  for (const r of runs) {
    if (blocked.has(r.organizationId)) await pauseAutomationRuns(r.organizationId);
  }
}
