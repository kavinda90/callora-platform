/**
 * The checks before a paid Gemini request (CLAUDE.md rule 4). The request may be
 * made only if this returns: every other outcome throws, a failed read included.
 */
import { prisma, logger, QuotaExceededError } from "@callora/shared";

const BILLING_SERVICE_URL = process.env.BILLING_SERVICE_URL || "http://billing-service:4006";
// The smallest amount that is refused once the cap is reached: 0 would still pass there.
const RESERVATION_CENTS = 1;
const CAP_TIMEOUT_MS = 5_000;

export class SpendCapRefusedError extends Error {
  readonly name = "SpendCapRefusedError";
}

export class SpendCapCheckError extends Error {
  readonly name = "SpendCapCheckError";
}

/** No subscription, or the plan's token limit is used up. A plan without a limit passes. */
async function assertTokensLeft(organizationId: string): Promise<void> {
  const sub = await prisma.subscription.findUnique({
    where: { organizationId },
    include: { plan: true },
  });
  if (!sub) throw new QuotaExceededError("GEMINI_TOKEN", 0, 0, 1);

  const limit = sub.plan.maxGeminiTokensPerMonth;
  if (limit === null) return;

  const now = new Date();
  const usage = await prisma.usageRecord.findFirst({
    where: { organizationId, periodStart: { lte: now }, periodEnd: { gt: now } },
    orderBy: { periodStart: "desc" },
    select: { aiTokens: true },
  });
  const used = usage?.aiTokens ?? 0;
  if (used >= limit) throw new QuotaExceededError("GEMINI_TOKEN", used, limit, 1);
}

/** Reserves the amount in billing-service. There is no way to give it back. */
async function reserveSpend(organizationId: string): Promise<void> {
  let status: number | undefined;
  try {
    const res = await fetch(`${BILLING_SERVICE_URL}/internal/spend-cap/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orgId: organizationId, costCents: RESERVATION_CENTS }),
      signal: AbortSignal.timeout(CAP_TIMEOUT_MS),
    });
    if (res.ok) return;
    status = res.status;
  } catch {
    // No answer: refused below.
  }
  if (status === 402) throw new SpendCapRefusedError("Spend cap reached");
  logger.warn({ organizationId, status }, "[lead-service] spend-cap check could not be completed");
  throw new SpendCapCheckError("Spend cap check failed");
}

export async function assertGeminiAllowed(organizationId: string): Promise<void> {
  await assertTokensLeft(organizationId);
  await reserveSpend(organizationId);
}
