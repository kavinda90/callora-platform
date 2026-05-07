/**
 * Wave F3 — Auto-winner promotion.
 *
 * Runs hourly. For each (org, industry, persona) bucket with ≥2 ACTIVE
 * variants, if the leader has ≥ MIN_TRIALS trials AND its qualified-rate
 * lift over the runner-up clears MIN_LIFT, the leader is flipped to
 * WINNER and every other ACTIVE variant in the bucket goes to LOSER.
 *
 * The org can re-open the experiment by flipping a LOSER back to ACTIVE
 * from the Prompt Lab UI.
 */

import { Job } from "bullmq";
import { prisma, logger } from "@callora/shared";

const MIN_TRIALS = Number(process.env.PROMPT_PROMOTION_MIN_TRIALS || 50);
const MIN_LIFT = Number(process.env.PROMPT_PROMOTION_MIN_LIFT || 0.15);

type Variant = {
  id: string;
  organizationId: string;
  industry: string | null;
  persona: string | null;
  trials: number;
  qualified: number;
};

function bucketKey(v: Pick<Variant, "organizationId" | "industry" | "persona">): string {
  return `${v.organizationId}|${v.industry ?? ""}|${v.persona ?? ""}`;
}

export async function promptPromotionWorker(_job: Job): Promise<{ promoted: number }> {
  const variants = (await prisma.promptVariant.findMany({
    where: { status: "ACTIVE" },
    select: {
      id: true, organizationId: true, industry: true, persona: true,
      trials: true, qualified: true,
    },
  })) as Variant[];

  // Group by bucket.
  const buckets = new Map<string, Variant[]>();
  for (const v of variants) {
    const k = bucketKey(v);
    const arr = buckets.get(k) ?? [];
    arr.push(v);
    buckets.set(k, arr);
  }

  let promoted = 0;
  for (const [, arr] of buckets) {
    if (arr.length < 2) continue;
    const ranked = arr
      .map((v) => ({ ...v, rate: v.trials > 0 ? v.qualified / v.trials : 0 }))
      .sort((a, b) => b.rate - a.rate);
    const leader = ranked[0];
    const runnerUp = ranked[1];
    if (leader.trials < MIN_TRIALS) continue;
    const lift = runnerUp.rate > 0
      ? (leader.rate - runnerUp.rate) / runnerUp.rate
      : leader.rate; // if runner-up has 0% conversion, any leader > 0 wins
    if (lift < MIN_LIFT) continue;

    await prisma.promptVariant.update({
      where: { id: leader.id },
      data: { status: "WINNER", promotedAt: new Date() },
    });
    await prisma.promptVariant.updateMany({
      where: { id: { in: ranked.slice(1).map((v) => v.id) } },
      data: { status: "LOSER" },
    });
    promoted++;
    logger.info(
      {
        orgId: leader.organizationId,
        bucket: { industry: leader.industry, persona: leader.persona },
        leader: leader.id,
        leaderRate: leader.rate,
        runnerUpRate: runnerUp.rate,
        lift,
      },
      "[promptPromotion] promoted winner",
    );
  }
  return { promoted };
}
