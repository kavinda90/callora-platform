/**
 * Wave F8 — Daily scorecard worker.
 *
 * Scores yesterday's completed calls (transcript present, not yet
 * scored) and recomputes the bottom-5% review flags per org.
 */

import { Job } from "bullmq";
import { prisma, logger, isOrgBlocked, reserveGemini, refusalAnswer } from "@callora/shared";
import { scoreCall, recomputeFlags } from "../services/callScorecard.js";

/** For the log: no error message, it can hold transcript or vendor text. */
const errorCode = (err: unknown): unknown =>
  refusalAnswer(err)?.error ?? (err as { code?: unknown } | null)?.code;

export async function scorecardWorker(_job: Job): Promise<{ scored: number; flagged: number }> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  // Find calls with a transcript that don't have a scorecard yet.
  const calls = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: since },
      transcript: { not: null },
      // Nothing to ask about, so nothing to reserve.
      NOT: { transcript: "" },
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
  const callsByOrg = new Map<string, string[]>();
  for (const c of calls) {
    if (!c.lead) continue;
    const ids = callsByOrg.get(c.lead.organizationId);
    if (ids) ids.push(c.id);
    else callsByOrg.set(c.lead.organizationId, [c.id]);
  }

  let scored = 0;
  let flaggedTotal = 0;
  for (const [organizationId, ids] of callsByOrg) {
    let scoredForOrg = 0;
    try {
      const unscored: string[] = [];
      for (const id of ids) {
        const has = await prisma.callScorecard.findUnique({ where: { callLogId: id }, select: { id: true } });
        if (!has) unscored.push(id);
      }
      if (unscored.length === 0 || (await isOrgBlocked(organizationId))) continue;

      // One reservation for all of the customer's calls tonight (CAL-174).
      const budget = await reserveGemini(organizationId, { requests: unscored.length });
      for (const id of unscored) {
        try {
          // Blocked or marked since the list was loaded (CAL-070, CAL-124).
          if (await isOrgBlocked(organizationId)) break;
          if ((await scoreCall(id, budget)).ok) scoredForOrg++;
        } catch (err) {
          // Refused midway: none of the customer's other calls would pass.
          if (refusalAnswer(err)) throw err;
          logger.warn({ organizationId, code: errorCode(err) }, "[scorecardWorker] score failed");
        }
      }
    } catch (err) {
      logger.warn({ organizationId, code: errorCode(err) }, "[scorecardWorker] calls left unscored");
    }

    if (scoredForOrg === 0) continue;
    scored += scoredForOrg;
    try {
      flaggedTotal += (await recomputeFlags(organizationId)).flagged;
    } catch (err) {
      logger.warn({ organizationId, code: errorCode(err) }, "[scorecardWorker] flags not recomputed");
    }
  }
  return { scored, flagged: flaggedTotal };
}
