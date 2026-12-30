/**
 * CAL-287, D-037 — calls that nobody judged because the customer's AI usage or
 * spending limit was used up, or the AI was away: judged once there is room again.
 *
 * The list is the released claims of `judgeCall`; a call that is judged isn't on it
 * any more. Apart from the campaign queue and the sweep, so it holds nothing up.
 */
import { prisma, reportError, stopping } from "@callora/shared";
import { JUDGED_STEP, judgeCall } from "./callCompletedWorker.js";

const INTERVAL_MS = 15 * 60_000;
/** The month's limit is free again by then. */
const MAX_AGE_MS = 35 * 24 * 60 * 60_000;
/** The call's own job tries three times within minutes. */
const SETTLE_MS = 15 * 60_000;
/** Per customer and round, so that one with very many leaves room for the others. */
const PER_CUSTOMER = 20;
const CLAIMS_READ = 1_000;

const report = (err: unknown) => reportError("job", "campaign-service", err);

async function judgeForCustomer(organizationId: string, missed: () => object): Promise<void> {
  const claims: { stepKey: string }[] = await prisma.contactAttempt.findMany({
    where: { ...missed(), organizationId },
    // The one refused longest ago first: one that is always refused goes to the end.
    orderBy: { settledAt: "asc" },
    select: { stepKey: true },
    take: CLAIMS_READ,
  });
  let judged = 0;
  for (const { stepKey } of claims) {
    if (stopping.aborted || judged === PER_CUSTOMER) return;
    const call = await prisma.callLog.findFirst({
      where: {
        id: stepKey.slice(JUDGED_STEP.length),
        status: "COMPLETED",
        createdAt: { gt: new Date(Date.now() - MAX_AGE_MS) },
        lead: { organizationId, deletedAt: null },
      },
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
    if (!call?.transcript || !call.lead) continue;
    judged++;
    // Still no room, so none for the rest either.
    if ((await judgeCall(call.lead, { ...call, transcript: call.transcript })) === "no_room") return;
  }
}

export async function judgeMissedCalls(): Promise<void> {
  const missed = () => ({
    state: "RELEASED" as const,
    stepKey: { startsWith: JUDGED_STEP },
    claimedAt: { gt: new Date(Date.now() - MAX_AGE_MS), lt: new Date(Date.now() - SETTLE_MS) },
  });
  const waiting: { organizationId: string }[] = await prisma.contactAttempt.findMany({
    where: missed(),
    distinct: ["organizationId"],
    select: { organizationId: true },
  });
  if (!waiting.length) return;
  // Nothing is spent for a customer who doesn't pay, or who is being deleted.
  const customers: { id: string }[] = await prisma.organization.findMany({
    where: { id: { in: waiting.map((w) => w.organizationId) }, status: { in: ["ACTIVE", "TRIAL"] }, gdprDeletedAt: null },
    select: { id: true },
  });
  for (const { id } of customers) {
    if (stopping.aborted) return;
    await judgeForCustomer(id, missed).catch(report);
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
