import { prisma } from "@callora/shared";
import { CLAIMED_RECHECK_MS } from "./emailClaim.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * CAL-147 — a person waits at a step that was deleted: what now, given the next
 * step's wait. `stepKeys` are the keys under which the deleted step may have
 * reached them; no later step follows a contact that is unclear (D-012).
 */
export async function afterDeletedStep(
  organizationId: string,
  stepKeys: string[],
  due: Date,
  waitDays: number,
): Promise<{ next: "hold" } | { next: "look again" | "go on"; at: Date }> {
  const attempts: Array<{ state: string; claimedAt: Date }> = await prisma.contactAttempt.findMany({
    where: { organizationId, stepKey: { in: stepKeys }, state: { not: "RELEASED" } },
    select: { state: true, claimedAt: true },
  });
  if (attempts.some((a) => a.state === "UNKNOWN")) return { next: "hold" };
  if (attempts.some((a) => a.state === "CLAIMED")) {
    return { next: "look again", at: new Date(Date.now() + CLAIMED_RECHECK_MS) };
  }
  // The next one runs when it would have with the step in place.
  const from = Math.max(due.getTime(), ...attempts.map((a) => a.claimedAt.getTime()));
  return { next: "go on", at: new Date(from + waitDays * DAY_MS) };
}
