/**
 * CAL-287: what a customer has used of the plan's monthly limits, and whether AI is
 * used up, so that calls get no summary or verdict. Only their own figures: never
 * what something costs Callora (CAL-232).
 */
import { prisma } from "@callora/shared";
import { peekSpendCap } from "../spendCap.js";

export interface PlanUsage {
  /** Of the calendar month. A null limit: none. Without calls and leads in a trial, which has them for its whole life. */
  items: { key: "calls" | "leads" | "searches" | "emails"; used: number; limit: number | null }[];
  /** In percent: nobody knows what a token is. Null: no limit. */
  aiPercent: number | null;
  /** Why the AI judges no calls now. */
  aiStopped: "plan_limit" | "spend_cap" | "trial" | null;
}

export async function planUsage(organizationId: string, now = new Date()): Promise<PlanUsage | null> {
  const [sub, usage, cap] = await Promise.all([
    prisma.subscription.findUnique({ where: { organizationId }, select: { plan: true } }),
    // As the limits themselves are read (shared/src/quota).
    prisma.usageRecord.findFirst({
      where: { organizationId, periodStart: { lte: now }, periodEnd: { gt: now } },
      orderBy: { periodStart: "desc" },
      select: { callsMade: true, leadsScraped: true, placesScraped: true, emailsSent: true, aiTokens: true },
    }),
    peekSpendCap(organizationId),
  ]);
  if (!sub) return null;
  const { plan } = sub;
  const aiLimit: number | null = plan.maxGeminiTokensPerMonth;
  const aiUsed: number = usage?.aiTokens ?? 0;
  const capReached = cap.currentDayCents >= cap.dailyCapCents || cap.currentMonthCents >= cap.monthlyCapCents;
  const perSearch = 20; // A search counts 20 places (shared/src/quota).
  return {
    items: [
      ...(cap.trial
        ? []
        : [
            { key: "calls" as const, used: usage?.callsMade ?? 0, limit: plan.maxCallsPerMonth ?? plan.monthlyCallQuota },
            { key: "leads" as const, used: usage?.leadsScraped ?? 0, limit: plan.monthlyLeadQuota },
          ]),
      {
        key: "searches" as const,
        used: Math.ceil((usage?.placesScraped ?? 0) / perSearch),
        limit: plan.maxPlacesPerMonth === null ? null : Math.floor(plan.maxPlacesPerMonth / perSearch),
      },
      { key: "emails" as const, used: usage?.emailsSent ?? 0, limit: plan.maxEmailsPerMonth },
    ],
    aiPercent: aiLimit === null ? null : aiLimit > 0 ? Math.min(100, Math.floor((aiUsed / aiLimit) * 100)) : 100,
    aiStopped: aiLimit !== null && aiUsed >= aiLimit ? "plan_limit" : capReached ? (cap.trial ? "trial" : "spend_cap") : null,
  };
}
