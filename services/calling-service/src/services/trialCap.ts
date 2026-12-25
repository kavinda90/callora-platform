import { prisma } from "@callora/shared";

const TRIAL_CALL_CAP = Number(process.env.TRIAL_CALL_CAP ?? "20");

export class TrialCallCapExceededError extends Error {
  readonly name = "TrialCallCapExceededError";
  readonly cap: number;
  constructor(cap: number) {
    super(`Trial call cap of ${cap} reached. Upgrade to a paid plan to continue.`);
    this.cap = cap;
  }
}

/**
 * Trial-org call cap. Counts CallLog rows scoped via Lead → Organization, and
 * the calls that may have been made but have no log yet (CAL-081).
 *
 * `claimed`: calls counted here that the caller has just claimed itself. The
 * claim asks again after its charge, which makes claims of one organisation take
 * turns, so requests at the same moment can't pass the cap together.
 */
export async function assertWithinTrialCap(
  organizationId: string,
  db: Pick<typeof prisma, "organization" | "callLog" | "contactAttempt"> = prisma,
  claimed = 0,
): Promise<void> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { status: true },
  });
  if (!org) return;
  if (org.status !== "TRIAL") return;

  // In this order: a call that gets its log between the two is counted twice, not
  // missed by both.
  const unlogged = await db.contactAttempt.count({
    where: { organizationId, channel: "CALL", state: { in: ["CLAIMED", "UNKNOWN"] } },
  });
  const used = await db.callLog.count({
    where: { lead: { organizationId } },
  });
  if (used + unlogged - claimed >= TRIAL_CALL_CAP) {
    throw new TrialCallCapExceededError(TRIAL_CALL_CAP);
  }
}
