import { prisma, TRIAL_LIMITS, trialUsage } from "@callora/shared";

export class TrialCallCapExceededError extends Error {
  readonly name = "TrialCallCapExceededError";
  readonly cap: number;
  constructor(cap: number) {
    super(`Trial call cap of ${cap} reached. Upgrade to a paid plan to continue.`);
    this.cap = cap;
  }
}

/**
 * A trial's calls in its whole life (CAL-076), counted by the units taken for them:
 * a call that Vapi refused has given its unit back, one of which we never learned
 * keeps it. Practice calls take none, and are refused too once the calls are used.
 *
 * `claimed`: units counted here that the caller has just taken itself. The claim
 * asks again after its charge, which makes claims of one organisation take turns,
 * so requests at the same moment can't pass the cap together.
 */
export async function assertWithinTrialCap(
  organizationId: string,
  db: Pick<typeof prisma, "organization" | "usageRecord"> = prisma,
  claimed = 0,
): Promise<void> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { status: true },
  });
  if (org?.status !== "TRIAL") return;
  const { calls } = await trialUsage(db, organizationId);
  if (calls - claimed >= TRIAL_LIMITS.calls) throw new TrialCallCapExceededError(TRIAL_LIMITS.calls);
}
