/**
 * CAL-287: what a customer has used of the plan's monthly limits, and whether calls
 * or the AI are stopped by a limit. Only their own figures: never what something
 * costs Callora (CAL-232).
 */
import { callMinutesUsed, PLAN_CALL_MINUTES, prisma } from "@callora/shared";
import { peekSpendCap } from "../spendCap.js";

type Item = { key: "calls" | "minutes" | "leads" | "searches" | "emails"; used: number; limit: number | null };

export interface PlanUsage {
  /** Of the calendar month. A null limit: none. Without calls and leads in a trial, which has them for its whole life. */
  items: Item[];
  /** In percent: nobody knows what a token is. Null: no limit. In a trial, of its whole life. */
  aiPercent: number | null;
  /** What has run out: the AI of the plan or of the trial, or the money for calls and AI. */
  stopped: "plan_limit" | "spend_cap_day" | "spend_cap" | "trial" | null;
  trial: boolean;
}

/** What a call reserves (calling-service, services/vapi.ts). With less left, calls are refused. */
const CALL_CENTS = Number(process.env.SPEND_CAP_CALL_TRIGGER_CENTS) || 50;
/** A search counts 20 places (shared/src/quota). */
export const PER_SEARCH = 20;

const percent = (used: number, limit: number) => (limit > 0 ? Math.min(100, Math.floor((used / limit) * 100)) : 100);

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
  const { trial } = cap;

  const items: Item[] = [];
  if (!trial) {
    items.push({ key: "calls", used: usage?.callsMade ?? 0, limit: plan.maxCallsPerMonth ?? plan.monthlyCallQuota });
    const minutes = PLAN_CALL_MINUTES[plan.tier];
    if (minutes) items.push({ key: "minutes", used: await callMinutesUsed(prisma, organizationId, now), limit: minutes });
    items.push({ key: "leads", used: usage?.leadsScraped ?? 0, limit: plan.monthlyLeadQuota });
  }
  items.push(
    {
      key: "searches",
      used: Math.ceil((usage?.placesScraped ?? 0) / PER_SEARCH),
      limit: plan.maxPlacesPerMonth === null ? null : Math.floor(plan.maxPlacesPerMonth / PER_SEARCH),
    },
    { key: "emails", used: usage?.emailsSent ?? 0, limit: plan.maxEmailsPerMonth },
  );

  const aiLimit: number | null = plan.maxGeminiTokensPerMonth;
  const ofPlan = aiLimit === null ? null : percent(usage?.aiTokens ?? 0, aiLimit);
  const needed = trial ? 1 : CALL_CENTS;
  const monthOver = cap.monthlyCapCents - cap.currentMonthCents < needed;
  const noMoney = monthOver || cap.dailyCapCents - cap.currentDayCents < needed;
  return {
    items,
    // A trial's AI is limited by money too.
    aiPercent: trial ? Math.max(ofPlan ?? 0, percent(cap.currentMonthCents, cap.monthlyCapCents)) : ofPlan,
    stopped: trial ? (noMoney || ofPlan === 100 ? "trial" : null) : noMoney ? (monthOver ? "spend_cap" : "spend_cap_day") : ofPlan === 100 ? "plan_limit" : null,
    trial,
  };
}
