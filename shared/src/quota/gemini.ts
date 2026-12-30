/**
 * The checks before a paid Gemini request, and the count after it (CLAUDE.md
 * rule 4, CAL-174). A request may be made only if the check returns: every other
 * outcome throws, a failed read included.
 */
import prisma from "../prisma/index.js";
import { internalHeaders } from "../internal.js";
import { logger } from "../observability/logger.js";
import { QuotaExceededError, recordUsage } from "./index.js";

const CAP_TIMEOUT_MS = 5_000;
// Billing takes whole cents and can't give them back; 25 requests cost less than one.
const REQUESTS_PER_CENT = 25;

export class SpendCapRefusedError extends Error {
  readonly name = "SpendCapRefusedError";
}

export class SpendCapCheckError extends Error {
  readonly name = "SpendCapCheckError";
}

const billingUrl = () => process.env.BILLING_SERVICE_URL || "http://billing-service:4006";

/**
 * Reserves the amount in billing-service. Returns when, for `releaseSpend`, or null if
 * nothing was taken (a trial's calls).
 * `action` names what has a limit of its own during a trial ("call", "campaign-run"):
 * it then takes nothing from the trial's money for everything else (CAL-076).
 */
export async function reserveSpend(
  organizationId: string,
  cents: number,
  { timeoutMs = CAP_TIMEOUT_MS, action }: { timeoutMs?: number; action?: "call" | "campaign-run" } = {}
): Promise<Date | null> {
  // 0 passes in billing also once the cap is reached.
  if (!Number.isInteger(cents) || cents < 1) throw new SpendCapCheckError("Nothing to reserve");

  let status: number | undefined;
  // Before the request: around midnight the amount then stays taken, rather than
  // coming off a day it wasn't counted in.
  const reservedAt = new Date();
  try {
    // The address is read per request: the io bundle sets it after its imports.
    const res = await fetch(`${billingUrl()}/internal/spend-cap/check`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ orgId: organizationId, costCents: cents, action }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { reserved?: unknown } | null;
      return body?.reserved === true ? reservedAt : null;
    }
    status = res.status;
  } catch {
    // No answer: refused below.
  }
  if (status === 402) throw new SpendCapRefusedError("Spend cap reached");
  logger.warn({ organizationId, status }, "[quota] spend-cap check could not be completed");
  throw new SpendCapCheckError("Spend cap check failed");
}

/**
 * Gives back what `reserveSpend` took for something that certainly didn't happen
 * (CAL-307). Never throws, and tried once: twice could give back too much.
 */
export async function releaseSpend(organizationId: string, cents: number, reservedAt: Date | null): Promise<void> {
  if (!reservedAt) return;
  let status: number | undefined;
  try {
    const res = await fetch(`${billingUrl()}/internal/spend-cap/release`, {
      method: "POST",
      headers: internalHeaders(),
      body: JSON.stringify({ orgId: organizationId, costCents: cents, reservedAt }),
      signal: AbortSignal.timeout(CAP_TIMEOUT_MS),
    });
    if (res.ok) return;
    status = res.status;
  } catch {
    // No answer: it stays reserved.
  }
  logger.warn({ organizationId, status }, "[quota] reservation not given back");
}

/** No subscription, or the plan's limit is used up. A plan without a limit passes. */
export async function assertPlanLimitLeft(
  organizationId: string,
  kind: "GEMINI_TOKEN" | "PLACES"
): Promise<void> {
  const sub = await prisma.subscription.findUnique({
    where: { organizationId },
    include: { plan: true },
  });
  if (!sub) throw new QuotaExceededError(kind, 0, 0, 1);

  const limit =
    kind === "PLACES" ? sub.plan.maxPlacesPerMonth : sub.plan.maxGeminiTokensPerMonth;
  if (limit === null) return;

  const now = new Date();
  const usage = await prisma.usageRecord.findFirst({
    where: { organizationId, periodStart: { lte: now }, periodEnd: { gt: now } },
    orderBy: { periodStart: "desc" },
    select: { aiTokens: true, placesScraped: true },
  });
  const used = (kind === "PLACES" ? usage?.placesScraped : usage?.aiTokens) ?? 0;
  if (used < limit) return;
  throw new QuotaExceededError(kind, used, limit, 1);
}

/** What one piece of work has reserved. Only `reserveGemini` makes one. */
class GeminiBudget {
  private taken = 0;

  constructor(
    private readonly organizationId: string,
    private readonly requests: number
  ) {}

  /** Call before each request. Throws after `requests`, or once the limit is used up. */
  async next(): Promise<void> {
    if (this.taken >= this.requests) throw new SpendCapCheckError("No reserved request left");
    // Counted before the read, so that calls at the same time can't take more.
    const first = this.taken++ === 0;
    // reserveGemini has just read the limit for the first one.
    if (!first) await assertPlanLimitLeft(this.organizationId, "GEMINI_TOKEN");
  }

  /** Counts the tokens also above the limit: they are spent. Never throws. */
  async record(tokens: number): Promise<void> {
    if (!(tokens > 0)) return;
    try {
      await recordUsage(this.organizationId, "aiToken", Math.ceil(tokens));
    } catch (err) {
      logger.error(
        { organizationId: this.organizationId, code: (err as { code?: unknown } | null)?.code },
        "[quota] Gemini tokens not recorded"
      );
    }
  }
}
export type { GeminiBudget };

/** The token limit first, then the money for up to `requests` requests. */
export async function reserveGemini(
  organizationId: string,
  { requests = 1, timeoutMs }: { requests?: number; timeoutMs?: number } = {}
): Promise<GeminiBudget> {
  if (!Number.isInteger(requests) || requests < 1) {
    throw new SpendCapCheckError("Nothing to reserve");
  }
  await assertPlanLimitLeft(organizationId, "GEMINI_TOKEN");
  await reserveSpend(organizationId, Math.ceil(requests / REQUESTS_PER_CENT), { timeoutMs });
  return new GeminiBudget(organizationId, requests);
}

interface GeminiResult {
  response?: {
    text?: () => string;
    usageMetadata?: {
      totalTokenCount?: number;
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  };
}

/** Google's count, otherwise characters / 4 (embeddings report none). */
export function geminiTokens(result: unknown, sentText: string): number {
  const response = (result as GeminiResult | null | undefined)?.response;
  const meta = response?.usageMetadata;
  const total =
    meta?.totalTokenCount ??
    (meta?.promptTokenCount ?? 0) + (meta?.candidatesTokenCount ?? 0);
  if (typeof total === "number" && total > 0) return total;

  let answer = "";
  try {
    answer = response?.text?.() ?? "";
  } catch {
    // A blocked answer has no text.
  }
  return Math.max(1, Math.ceil((sentText.length + answer.length) / 4));
}

export interface RefusalAnswer {
  status: 429 | 503;
  error: "quota_exceeded" | "spend_cap_exceeded" | "spend_cap_check_failed";
  explanation: string;
}

/**
 * What a route answers to a refusal. Null for any other error, a failed database
 * read included: nothing was checked then, so the caller must still not ask Gemini.
 */
export function refusalAnswer(err: unknown): RefusalAnswer | null {
  if (err instanceof QuotaExceededError) {
    return {
      status: 429,
      error: "quota_exceeded",
      explanation:
        err.kind === "PLACES"
          ? "Your plan has no lead searches left this month."
          : "Your plan has no AI usage left this month.",
    };
  }
  if (err instanceof SpendCapRefusedError) {
    return {
      status: 429,
      error: "spend_cap_exceeded",
      explanation: "Your spending limit is reached.",
    };
  }
  if (err instanceof SpendCapCheckError) {
    return {
      status: 503,
      error: "spend_cap_check_failed",
      explanation: "We couldn't check your spend limit, so nothing was run. Try again in a few minutes.",
    };
  }
  return null;
}
