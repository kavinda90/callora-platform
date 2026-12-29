import { prisma, QuotaExceededError } from "@callora/shared";

/** Call minutes a month (D-034). A trial has its own limits, Enterprise none. */
const MINUTES: Partial<Record<string, number>> = { STARTER: 600, PRO: 2_000 };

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
  const limit = sub && MINUTES[sub.plan.tier];
  if (!limit) return;
  // The same month as the plan's calls (`currentPeriod` in shared).
  const since = new Date(now.getFullYear(), now.getMonth(), 1);
  const { _sum } = await db.callLog.aggregate({
    where: {
      lead: { organizationId },
      createdAt: { gte: since },
      // Practice calls. Leaves out rows without Vapi's id too, which have no length.
      NOT: { vapiCallId: { startsWith: "sandbox_" } },
    },
    _sum: { duration: true },
  });
  const used = Math.floor((_sum.duration ?? 0) / 60);
  if (used >= limit) throw new QuotaExceededError("VAPI_CALL", used, limit, 1);
}
