/**
 * Wave F8 — Per-call scorecard.
 *
 * For each completed call with a transcript, ask Gemini for sub-scores
 * across 5 dimensions plus a 1-2 sentence critique. Write a single
 * CallScorecard row (idempotent on callLogId).
 *
 * After scoring an org's batch, recompute the bottom-5% threshold over
 * the trailing 30 days and flip `flaggedForReview` on rows below it so
 * the manager dashboard can pick them up.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { prisma, getSecret, logger, geminiTokens, type GeminiBudget } from "@callora/shared";
import { describeVendorError } from "../lib/vendorError.js";

const TRANSCRIPT_CHAR_CAP = 3500;

// Built per call: getSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel> {
  const key = await getSecret("GEMINI_API_KEY", "campaign-service");
  return new GoogleGenerativeAI(key).getGenerativeModel({
    model: "gemini-2.5-flash-lite",
    generationConfig: { responseMimeType: "application/json" },
  });
}

interface Scorecard {
  score: number;
  pacingScore: number;
  interruptionScore: number;
  objectionScore: number;
  confirmationScore: number;
  followThroughScore: number;
  critique: string;
}

async function scoreOne(transcript: string, budget: GeminiBudget): Promise<Scorecard | null> {
  const sys = `You are a sales call quality reviewer. Score the AI cold-caller's performance across 5 dimensions (each 0..100) and give a composite 0..100 score. Reply ONLY with JSON:
{
  "score": <composite 0-100>,
  "pacingScore": <0-100>,
  "interruptionScore": <0-100; 100 = AI never talked over the prospect>,
  "objectionScore": <0-100; 100 = handled objections cleanly>,
  "confirmationScore": <0-100; 100 = confirmed key facts (name, email, time)>,
  "followThroughScore": <0-100; 100 = clear next step>,
  "critique": "1-2 sentences, concrete + tactical"
}
Be honest — the median call should land 50-65, not 80+.`;
  const sent = transcript.slice(0, TRANSCRIPT_CHAR_CAP);
  // Outside the try: a refusal is for the caller, which stops asking for this customer.
  await budget.next();
  try {
    const model = await getModel();
    const r = await model.generateContent([{ text: sys }, { text: sent }]);
    await budget.record(geminiTokens(r, sys + sent));
    const parsed = JSON.parse(r.response.text().trim()) as Scorecard;
    return parsed;
  } catch (err) {
    logger.warn({ err: describeVendorError(err) }, "[scorecard] eval failed");
    return null;
  }
}

/** `budget` is the call's organisation's. Throws if it allows no further request. */
export async function scoreCall(callLogId: string, budget: GeminiBudget): Promise<{ ok: boolean }> {
  const call = await prisma.callLog.findUnique({
    where: { id: callLogId },
    select: {
      id: true, transcript: true, promptVariantId: true,
      lead: { select: { id: true, organizationId: true, assignedToId: true } },
    },
  });
  if (!call?.transcript || !call.lead) return { ok: false };

  const sc = await scoreOne(call.transcript, budget);
  if (!sc) return { ok: false };

  await prisma.callScorecard.upsert({
    where: { callLogId },
    create: {
      organizationId: call.lead.organizationId,
      callLogId,
      leadId: call.lead.id,
      userId: call.lead.assignedToId,
      promptVariantId: call.promptVariantId,
      score: Math.round(sc.score),
      pacingScore: Math.round(sc.pacingScore),
      interruptionScore: Math.round(sc.interruptionScore),
      objectionScore: Math.round(sc.objectionScore),
      confirmationScore: Math.round(sc.confirmationScore),
      followThroughScore: Math.round(sc.followThroughScore),
      critique: sc.critique?.slice(0, 2000),
    },
    update: {
      score: Math.round(sc.score),
      pacingScore: Math.round(sc.pacingScore),
      interruptionScore: Math.round(sc.interruptionScore),
      objectionScore: Math.round(sc.objectionScore),
      confirmationScore: Math.round(sc.confirmationScore),
      followThroughScore: Math.round(sc.followThroughScore),
      critique: sc.critique?.slice(0, 2000),
      scoredAt: new Date(),
    },
  });
  return { ok: true };
}

/**
 * For an org: recompute the bottom-5% threshold over the trailing 30
 * days and flip `flaggedForReview` on rows below it. Idempotent.
 */
export async function recomputeFlags(organizationId: string): Promise<{ flagged: number }> {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const all = await prisma.callScorecard.findMany({
    where: { organizationId, scoredAt: { gte: since } },
    select: { id: true, score: true },
  });
  if (all.length < 20) return { flagged: 0 }; // not enough data

  const sorted = [...all].sort((a, b) => a.score - b.score);
  const idx = Math.floor(sorted.length * 0.05);
  const threshold = sorted[idx]?.score ?? 0;

  // Flag below threshold; unflag above.
  const flagIds = sorted.slice(0, idx + 1).map((r) => r.id);
  const unflagIds = sorted.slice(idx + 1).map((r) => r.id);

  await prisma.$transaction([
    prisma.callScorecard.updateMany({ where: { id: { in: flagIds } }, data: { flaggedForReview: true } }),
    prisma.callScorecard.updateMany({ where: { id: { in: unflagIds } }, data: { flaggedForReview: false } }),
  ]);
  logger.info(
    { organizationId, threshold, flagged: flagIds.length },
    "[scorecard] flags recomputed",
  );
  return { flagged: flagIds.length };
}
