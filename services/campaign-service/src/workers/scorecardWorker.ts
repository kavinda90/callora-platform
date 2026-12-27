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

/** For all customers together: campaign calls wait on the same queue meanwhile. */
const CALLS_PER_NIGHT = 500;

/** What each may take of `total`, one at a time in turn, so that a small customer isn't left out (CAL-182). */
export function fairShares(wanted: number[], total: number): number[] {
  const shares = wanted.map(() => 0);
  let left = total;
  while (left > 0) {
    const open = wanted.flatMap((n, i) => (shares[i] < n ? [i] : []));
    if (!open.length) break;
    const each = Math.max(1, Math.floor(left / open.length));
    for (const i of open.slice(0, left)) {
      const take = Math.min(each, wanted[i] - shares[i]);
      shares[i] += take;
      left -= take;
    }
  }
  return shares;
}

/** The customer's newest calls with a transcript and no scorecard. */
async function unscoredCalls(organizationId: string, since: Date): Promise<string[]> {
  const calls: Array<{ id: string }> = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: since },
      transcript: { not: null },
      // Nothing to ask about, so nothing to reserve.
      NOT: { transcript: "" },
      lead: { organizationId },
    },
    select: { id: true },
    orderBy: { createdAt: "desc" },
    take: 2 * CALLS_PER_NIGHT,
  });
  if (!calls.length) return [];
  const scored: Array<{ callLogId: string }> = await prisma.callScorecard.findMany({
    where: { organizationId, callLogId: { in: calls.map((c) => c.id) } },
    select: { callLogId: true },
  });
  const done = new Set(scored.map((s) => s.callLogId));
  return calls.map((c) => c.id).filter((id) => !done.has(id));
}

export async function scorecardWorker(_job: Job): Promise<{ scored: number; flagged: number }> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const orgs = await prisma.organization.findMany({
    // No Gemini for an organisation being deleted (CAL-070) or blocked (CAL-124).
    where: {
      gdprDeletedAt: null,
      status: { in: ["TRIAL", "ACTIVE", "PAUSED_NO_CREDIT"] },
      // Only customers with calls: each costs a query below.
      leads: { some: { calls: { some: { createdAt: { gte: since }, transcript: { not: null } } } } },
    },
    select: { id: true },
  });
  const waiting: Array<[string, string[]]> = [];
  for (const { id } of orgs) {
    try {
      const ids = await unscoredCalls(id, since);
      if (ids.length) waiting.push([id, ids]);
    } catch (err) {
      logger.warn({ organizationId: id, code: errorCode(err) }, "[scorecardWorker] calls not read");
    }
  }
  const shares = fairShares(waiting.map(([, ids]) => ids.length), CALLS_PER_NIGHT);

  let scored = 0;
  let flaggedTotal = 0;
  for (const [i, [organizationId, ids]] of waiting.entries()) {
    let scoredForOrg = 0;
    try {
      const unscored = ids.slice(0, shares[i]);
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
