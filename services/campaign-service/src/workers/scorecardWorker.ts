/**
 * Wave F8 — Daily scorecard worker.
 *
 * Scores yesterday's completed calls (transcript present, not yet
 * scored) and recomputes the bottom-5% review flags per org.
 */

import { Job } from "bullmq";
import { prisma, logger, isOrgBlocked } from "@callora/shared";
import { scoreCall, recomputeFlags } from "../services/callScorecard.js";

export async function scorecardWorker(_job: Job): Promise<{ scored: number; flagged: number }> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  // Find calls with a transcript that don't have a scorecard yet.
  const calls = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: since },
      transcript: { not: null },
      // No Gemini for an organisation being deleted (CAL-070) or blocked
      // (CAL-124). Filtered here so their calls don't fill the 500.
      lead: {
        organization: {
          gdprDeletedAt: null,
          status: { in: ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT"] },
        },
      },
    },
    select: { id: true, lead: { select: { organizationId: true } } },
    take: 500,
  });
  const scoredOrgs = new Set<string>();
  let scored = 0;
  for (const c of calls) {
    if (!c.lead) continue;
    const has = await prisma.callScorecard.findUnique({ where: { callLogId: c.id }, select: { id: true } });
    if (has) continue;
    try {
      // Blocked or marked since the list was loaded (CAL-070, CAL-124).
      if (await isOrgBlocked(c.lead.organizationId)) continue;
      const r = await scoreCall(c.id);
      if (r.ok) {
        scored++;
        scoredOrgs.add(c.lead.organizationId);
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, callLogId: c.id }, "[scorecardWorker] score failed");
    }
  }

  let flaggedTotal = 0;
  for (const orgId of scoredOrgs) {
    const r = await recomputeFlags(orgId);
    flaggedTotal += r.flagged;
  }
  return { scored, flagged: flaggedTotal };
}
