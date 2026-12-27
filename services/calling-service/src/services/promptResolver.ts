/**
 * Wave F3 — Prompt resolver + A/B trial assignment.
 *
 * Resolution order for a (org, industry, persona) tuple:
 *   1. ACTIVE variants matching (industry, persona) exactly
 *   2. ACTIVE variants matching (industry, persona=null) — industry-only
 *   3. ACTIVE variants matching (industry=null, persona=null) — org default
 *   4. The org's static `Organization.aiSystemPrompt` (legacy fallback)
 *
 * Within a bucket:
 *   - If any variant has weight > 0 → weighted random pick.
 *   - Else → Thompson sampling on Beta(qualified+1, trials-qualified+1)
 *     (the "qualified" rate). New variants with 0 trials get a uniform
 *     prior so the explorer naturally tries them.
 *
 * The picked variant is recorded as a PromptTrial keyed on vapiCallId so
 * the end-of-call webhook can attribute the outcome.
 */

import { prisma, logger, type claimStep, describeVendorError } from "@callora/shared";

type Tx = Parameters<typeof claimStep>[0];

interface ResolveContext {
  organizationId: string;
  industry?: string | null;
  persona?: string | null;
  fallbackPrompt?: string | null;
  vapiCallId?: string | null;
  callLogId?: string | null;
  leadId?: string | null;
}

interface ResolvedPrompt {
  body: string;
  variantId: string | null;
}

type VariantRow = {
  id: string;
  body: string;
  weight: number;
  trials: number;
  qualified: number;
  industry: string | null;
  persona: string | null;
};

function sampleBeta(alpha: number, beta: number): number {
  // Cheap Beta(α,β) sampler via two Gammas approximated through inverse-CDF.
  // For our usage (small integers, online ranking) a simple expectation +
  // jitter is plenty and avoids pulling in a stats lib.
  const mean = alpha / (alpha + beta);
  const variance = (alpha * beta) / ((alpha + beta) ** 2 * (alpha + beta + 1));
  const stddev = Math.sqrt(variance);
  // Box-Muller for a single normal sample.
  const u1 = Math.max(Math.random(), 1e-9);
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0, Math.min(1, mean + z * stddev));
}

function pickByWeight(variants: VariantRow[]): VariantRow {
  const total = variants.reduce((s, v) => s + Math.max(0, v.weight), 0);
  if (total <= 0) return variants[0];
  let r = Math.random() * total;
  for (const v of variants) {
    r -= Math.max(0, v.weight);
    if (r <= 0) return v;
  }
  return variants[variants.length - 1];
}

function pickByThompson(variants: VariantRow[]): VariantRow {
  let best = variants[0];
  let bestScore = -1;
  for (const v of variants) {
    const alpha = v.qualified + 1;
    const beta = Math.max(0, v.trials - v.qualified) + 1;
    const score = sampleBeta(alpha, beta);
    if (score > bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

async function findBucket(
  organizationId: string,
  industry: string | null,
  persona: string | null,
): Promise<VariantRow[]> {
  const rows = await prisma.promptVariant.findMany({
    where: { organizationId, status: "ACTIVE", industry, persona },
    select: {
      id: true, body: true, weight: true, trials: true, qualified: true,
      industry: true, persona: true,
    },
  });
  return rows;
}

export async function resolvePromptForCall(ctx: ResolveContext): Promise<ResolvedPrompt> {
  const ind = ctx.industry?.toLowerCase().trim() || null;
  const per = ctx.persona?.toLowerCase().trim() || null;

  const buckets: Array<[string | null, string | null]> = [
    [ind, per],
    [ind, null],
    [null, null],
  ];

  let chosen: VariantRow | null = null;
  for (const [i, p] of buckets) {
    if (chosen) break;
    const rows = await findBucket(ctx.organizationId, i, p);
    if (!rows.length) continue;
    const anyWeighted = rows.some((r) => r.weight > 0);
    chosen = anyWeighted ? pickByWeight(rows) : pickByThompson(rows);
  }

  if (!chosen) {
    return { body: ctx.fallbackPrompt ?? "", variantId: null };
  }
  return { body: chosen.body, variantId: chosen.id };
}

/**
 * Records a PromptTrial after the Vapi call has been placed. Idempotent
 * on vapiCallId.
 */
export async function recordPromptTrial(args: {
  organizationId: string;
  variantId: string;
  vapiCallId: string;
  callLogId?: string | null;
  leadId?: string | null;
  industry?: string | null;
  persona?: string | null;
}): Promise<void> {
  try {
    await prisma.promptTrial.create({
      data: {
        organizationId: args.organizationId,
        variantId: args.variantId,
        vapiCallId: args.vapiCallId,
        callLogId: args.callLogId ?? null,
        leadId: args.leadId ?? null,
        industry: args.industry?.toLowerCase().trim() || null,
        persona: args.persona?.toLowerCase().trim() || null,
      },
    });
    await prisma.promptVariant.update({
      where: { id: args.variantId },
      data: { trials: { increment: 1 } },
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "P2002") {
      logger.warn(
        { err: describeVendorError(err) },
        "[promptResolver] failed to record trial",
      );
    }
  }
}

/**
 * Outcome attribution called from the end-of-call webhook. Maps the
 * Vapi end-state into a PromptOutcome and bumps the variant's
 * denormalised counters.
 */
export async function attributePromptOutcome(args: {
  vapiCallId: string;
  status: string; // CallLog.status: COMPLETED | NO_ANSWER | VOICEMAIL | ...
  qualified?: boolean;
  booked?: boolean;
  rejected?: boolean;
}): Promise<void> {
  const trial = await prisma.promptTrial.findUnique({
    where: { vapiCallId: args.vapiCallId },
  });
  if (!trial || trial.outcome !== "PENDING") return;

  let outcome: "NO_ANSWER" | "CONNECTED" | "QUALIFIED" | "BOOKED" | "REJECTED" | "ERROR" = "CONNECTED";
  if (args.status === "NO_ANSWER" || args.status === "VOICEMAIL") outcome = "NO_ANSWER";
  else if (args.booked) outcome = "BOOKED";
  else if (args.qualified) outcome = "QUALIFIED";
  else if (args.rejected) outcome = "REJECTED";
  else if (args.status === "FAILED") outcome = "ERROR";

  const inc: { connected?: { increment: number }; qualified?: { increment: number }; booked?: { increment: number } } = {};
  if (outcome === "CONNECTED" || outcome === "QUALIFIED" || outcome === "BOOKED") {
    inc.connected = { increment: 1 };
  }
  if (outcome === "QUALIFIED" || outcome === "BOOKED") {
    inc.qualified = { increment: 1 };
  }
  if (outcome === "BOOKED") {
    inc.booked = { increment: 1 };
  }
  // The same result can arrive twice at once (CAL-210): whoever takes the trial
  // out of PENDING counts it, and nobody else.
  await prisma.$transaction(async (tx: Tx) => {
    const { count } = await tx.promptTrial.updateMany({
      where: { id: trial.id, outcome: "PENDING" },
      data: { outcome, attributedAt: new Date() },
    });
    if (count !== 1 || !Object.keys(inc).length) return;
    await tx.promptVariant.update({
      where: { id: trial.variantId },
      data: inc,
    });
  });
}
