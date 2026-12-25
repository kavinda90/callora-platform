/**
 * Stops what an overdue, suspended, cancelled or deleted organisation has
 * running (CAL-124). Nothing here starts again by itself: the user resumes it.
 *
 * Each pause filters by organisation and by current state, and writes an audit
 * row only when it changed something, so two callers at once write one.
 */
import { prisma, findBlockedOrgs, logger } from "@callora/shared";

/** The hidden helper sequences of `coldSendAdhoc`. They have no page to resume them from. */
const SHADOW_NAME = "__outreach_shadow__";

async function audit(
  organizationId: string,
  entity: string,
  entityId: string | null,
  metadata?: { count: number },
): Promise<void> {
  try {
    await prisma.auditLog.create({
      data: {
        actorType: "SYSTEM",
        actorId: "system",
        organizationId,
        targetOrganizationId: organizationId,
        action: "WORK_PAUSED_ORG_BLOCKED",
        entity,
        entityId,
        metadata,
      },
    });
  } catch (err) {
    // The work is paused already; a failed audit row must not undo or repeat that.
    logger.error(
      { organizationId, entity, entityId, err: (err as Error)?.name },
      "[org-blocked] audit write failed",
    );
  }
}

export async function pauseColdSequence(organizationId: string, id: string): Promise<void> {
  const { count } = await prisma.coldSequence.updateMany({
    where: { id, organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "ColdSequence", id);
}

async function pauseOutreachSequence(organizationId: string, id: string): Promise<void> {
  const { count } = await prisma.outreachSequence.updateMany({
    where: { id, organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "OutreachSequence", id);
}

export async function pauseEmailCampaign(
  organizationId: string,
  id: string,
  from: Array<"SENDING" | "SCHEDULED">,
): Promise<void> {
  const { count } = await prisma.emailCampaign.updateMany({
    where: { id, organizationId, status: { in: from } },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "EmailCampaign", id);
}

/** All running automations of the organisation at once, with one audit row. */
export async function pauseAutomationRuns(organizationId: string): Promise<void> {
  const { count } = await prisma.emailAutomationRun.updateMany({
    where: { organizationId, status: "RUNNING" },
    data: { status: "PAUSED" },
  });
  if (count) await audit(organizationId, "EmailAutomationRun", null, { count });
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
