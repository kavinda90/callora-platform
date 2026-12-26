/**
 * CAL-169 — while marketing email is off, whatever is stored as running is
 * stopped, so that nothing starts by itself when a switch is turned on. Texts,
 * lists and dates are kept. A person has to resume a campaign and switch an
 * automation on again; paused runs stay paused.
 */
import { prisma } from "@callora/shared";
import { EMAIL_AUTOMATIONS_ENABLED, EMAIL_CAMPAIGNS_ENABLED } from "./marketingSwitches.js";
import { deactivateAutomations, pauseAutomationRuns, pauseEmailCampaign } from "./pauseBlockedOrgs.js";

const ACTION = "WORK_PAUSED_EMAIL_OFF";

export async function stopMarketingWhileOff(): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) {
    const campaigns = await prisma.emailCampaign.findMany({
      where: { status: { in: ["SENDING", "SCHEDULED"] } },
      select: { id: true, organizationId: true },
    });
    for (const c of campaigns) await pauseEmailCampaign(c.organizationId, c.id, ["SENDING", "SCHEDULED"], ACTION);
  }
  if (!EMAIL_AUTOMATIONS_ENABLED) {
    // Automations first, so that no new run can follow the pause.
    const active = await prisma.emailAutomation.findMany({
      where: { active: true },
      select: { organizationId: true },
      distinct: ["organizationId"],
    });
    for (const { organizationId } of active) await deactivateAutomations(organizationId, ACTION);
    const runs = await prisma.emailAutomationRun.findMany({
      where: { status: "RUNNING" },
      select: { organizationId: true },
      distinct: ["organizationId"],
    });
    for (const { organizationId } of runs) await pauseAutomationRuns(organizationId, ACTION);
  }
}
