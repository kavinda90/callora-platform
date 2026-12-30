import { callMinutesUsed, PLAN_CALL_MINUTES, prisma, QuotaExceededError } from "@callora/shared";

/**
 * Refuses a call once the plan's minutes for the calendar month are used up.
 * A call counts when it has ended, so those still running can go past the limit,
 * each by its longest time at most.
 */
export async function assertMinutesLeft(
  organizationId: string,
  db: Pick<typeof prisma, "subscription" | "callLog"> = prisma,
  now = new Date(),
): Promise<void> {
  const sub = await db.subscription.findUnique({
    where: { organizationId },
    select: { plan: { select: { tier: true } } },
  });
  const limit = sub && PLAN_CALL_MINUTES[sub.plan.tier];
  if (!limit) return;
  const used = await callMinutesUsed(db, organizationId, now);
  if (used >= limit) throw new QuotaExceededError("VAPI_CALL", used, limit, 1);
}
