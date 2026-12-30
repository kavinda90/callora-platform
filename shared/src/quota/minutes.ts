import type { PrismaClient } from "../prisma/generated/index.js"; // type only: must be erased

/** Call minutes a month (D-034). A trial has its own limits, Enterprise none. */
export const PLAN_CALL_MINUTES: Partial<Record<string, number>> = { STARTER: 600, PRO: 2_000 };

/** Whole minutes of the calls that ended this month, without practice calls. */
export async function callMinutesUsed(
  db: Pick<PrismaClient, "callLog">,
  organizationId: string,
  now = new Date(),
): Promise<number> {
  // The same month as the plan's calls (`currentPeriod` in ./index.ts).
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
  return Math.floor((_sum.duration ?? 0) / 60);
}
