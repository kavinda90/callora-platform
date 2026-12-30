/**
 * CAL-287, D-037 — calls that nobody judged because the customer's AI usage or
 * spending limit was used up, or the AI was away: judged once there is room again.
 *
 * The list is the released claims of `judgeCall`; a call that is judged isn't on it
 * any more. Apart from the campaign queue and the sweep, so it holds nothing up.
 */
import { prisma, reportError, stopping } from "@callora/shared";
import { JUDGED_STEP, judgeCall, type JudgedLead } from "./callCompletedWorker.js";

const INTERVAL_MS = 15 * 60_000;
/** The month's limit is free again by then. */
const MAX_AGE_MS = 35 * 24 * 60 * 60_000;
/** The call's own job tries three times within minutes. */
const SETTLE_MS = 15 * 60_000;
/** Per customer and round, so that one with very many leaves room for the others. */
const PER_CUSTOMER = 20;
const CLAIMS_READ = 1_000;
/** The rest of the month's AI usage is kept for the calls still to come. */
const SHARE_OF_LIMIT = 0.8;
/** So many without an answer in a row: the AI is probably away, and each try can cost. */
const MAX_FAILURES = 3;

const report = (err: unknown) => reportError("job", "campaign-service", err);

const missedClaims = () => ({
  state: "RELEASED" as const,
  stepKey: { startsWith: JUDGED_STEP },
  claimedAt: { gt: new Date(Date.now() - MAX_AGE_MS), lt: new Date(Date.now() - SETTLE_MS) },
});

async function hasUsageToSpare(organizationId: string): Promise<boolean> {
  const sub = await prisma.subscription.findUnique({
    where: { organizationId },
    select: { plan: { select: { maxGeminiTokensPerMonth: true } } },
  });
  const limit: number | null | undefined = sub?.plan?.maxGeminiTokensPerMonth;
  if (limit == null) return !!sub;
  const now = new Date();
  const usage = await prisma.usageRecord.findFirst({
    where: { organizationId, periodStart: { lte: now }, periodEnd: { gt: now } },
    orderBy: { periodStart: "desc" },
    select: { aiTokens: true },
  });
  return (usage?.aiTokens ?? 0) < limit * SHARE_OF_LIMIT;
}

interface MissedCall {
  id: string;
  transcript: string;
  createdAt: Date;
  lead: JudgedLead;
}

/** The newest first: they are worth the most. */
async function missedCallsOf(organizationId: string): Promise<MissedCall[]> {
  const claims: { stepKey: string }[] = await prisma.contactAttempt.findMany({
    where: { ...missedClaims(), organizationId },
    orderBy: { claimedAt: "desc" },
    select: { stepKey: true },
    take: CLAIMS_READ,
  });
  const calls = await prisma.callLog.findMany({
    where: {
      id: { in: claims.map(({ stepKey }) => stepKey.slice(JUDGED_STEP.length)) },
      status: "COMPLETED",
      transcript: { not: null, notIn: ["", "[REDACTED]"] },
      createdAt: { gt: new Date(Date.now() - MAX_AGE_MS) },
      // A demo's lead must not become a qualified one (CAL-208).
      lead: { organizationId, deletedAt: null, campaign: { name: { not: "__DEMO__" } } },
    },
    orderBy: { createdAt: "desc" },
    // More than are judged: some have a newer conversation.
    take: 10 * PER_CUSTOMER,
    select: {
      id: true, transcript: true, createdAt: true,
      lead: {
        select: {
          id: true, organizationId: true, businessName: true, phone: true,
          campaign: { select: { id: true, name: true, organizationId: true } },
        },
      },
    },
  });
  // The query leaves out calls without a transcript.
  return calls as MissedCall[];
}

/** What they said since then counts, not this call: they may have changed their mind. */
async function talkedSince(call: MissedCall): Promise<boolean> {
  return !!(await prisma.callLog.findFirst({
    where: { leadId: call.lead.id, createdAt: { gt: call.createdAt }, status: "COMPLETED", transcript: { not: null, notIn: [""] } },
    select: { id: true },
  }));
}

async function judgeForCustomer(organizationId: string): Promise<void> {
  let failures = 0;
  let judged = 0;
  for (const call of await missedCallsOf(organizationId)) {
    if (stopping.aborted || judged === PER_CUSTOMER || !(await hasUsageToSpare(organizationId))) return;
    if (await talkedSince(call)) continue;
    judged++;
    const verdict = await judgeCall(call.lead, call);
    // Still no room, so none for the rest either.
    if (verdict === "no_room") return;
    failures = verdict ? 0 : failures + 1;
    if (failures === MAX_FAILURES) return;
  }
}

export async function judgeMissedCalls(): Promise<void> {
  const waiting = await prisma.contactAttempt.groupBy({
    by: ["organizationId"],
    where: missedClaims(),
  });
  if (!waiting.length) return;
  // Nothing is spent for a customer who doesn't pay, or who is being deleted.
  const customers: { id: string }[] = await prisma.organization.findMany({
    where: { id: { in: waiting.map((w) => w.organizationId) }, status: { in: ["ACTIVE", "TRIAL"] }, gdprDeletedAt: null },
    select: { id: true },
  });
  let failures = 0;
  for (const { id } of customers) {
    if (stopping.aborted) return;
    try {
      await judgeForCustomer(id);
      failures = 0;
    } catch (err) {
      report(err);
      if (++failures === MAX_FAILURES) return;
    }
  }
}

export function startMissedCalls(): void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy || stopping.aborted) return;
    busy = true;
    void judgeMissedCalls().catch(report).finally(() => (busy = false));
  }, INTERVAL_MS);
  timer.unref();
  stopping.addEventListener("abort", () => clearInterval(timer), { once: true });
}
