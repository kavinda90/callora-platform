/**
 * CAL-169 — while marketing email is off, whatever is stored as running is
 * stopped, so that nothing starts by itself when a switch is turned on. Texts,
 * lists and dates are kept. A person has to resume a campaign and switch an
 * automation on again; paused runs stay paused.
 */
import { prisma, reportError } from "@callora/shared";
import { EMAIL_AUTOMATIONS_ENABLED, EMAIL_CAMPAIGNS_ENABLED } from "./marketingSwitches.js";
import { deactivateAutomations, pauseAutomationRuns, pauseEmailCampaign } from "./pauseBlockedOrgs.js";

const ACTION = "WORK_PAUSED_EMAIL_OFF";

const report = (err: unknown) => reportError("job", "notification-service", err);

/** One organisation's failure, or one table's, must not keep the others running. */
async function each<T extends { organizationId: string }>(find: Promise<T[]>, stop: (row: T) => Promise<void>): Promise<void> {
  for (const row of await find.catch((err) => (report(err), []))) await stop(row).catch(report);
}

export async function stopMarketingWhileOff(): Promise<void> {
  if (!EMAIL_CAMPAIGNS_ENABLED) {
    await each(
      prisma.emailCampaign.findMany({
        where: { status: { in: ["SENDING", "SCHEDULED"] } },
        select: { id: true, organizationId: true },
      }),
      (c: { id: string; organizationId: string }) => pauseEmailCampaign(c.organizationId, c.id, ["SENDING", "SCHEDULED"], ACTION),
    );
  }
  if (!EMAIL_AUTOMATIONS_ENABLED) {
    // Automations first, so that no new run can follow the pause.
    await each(
      prisma.emailAutomation.findMany({
        where: { active: true },
        select: { organizationId: true },
        distinct: ["organizationId"],
      }),
      (a) => deactivateAutomations(a.organizationId, ACTION),
    );
    await each(
      prisma.emailAutomationRun.findMany({
        where: { status: "RUNNING" },
        select: { organizationId: true },
        distinct: ["organizationId"],
      }),
      (r) => pauseAutomationRuns(r.organizationId, ACTION),
    );
  }
}
