/**
 * Wave F7 — Shadow mode for prompt variants.
 *
 * Replays a sample of recently-completed call transcripts through a
 * candidate PromptVariant via Gemini and asks "would the outcome have
 * differed?". Stores `PromptShadowResult` rows + rolls counters into
 * the parent `PromptShadowRun`.
 *
 * No real dialing. Cost is bounded by sampleSize * ~3k tokens per call.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import {
  prisma,
  logger,
  isOrgBlocked,
  isOrgClosed,
  geminiTokens,
  QuotaExceededError,
  type GeminiBudget,
  describeVendorError,
} from "@callora/shared";
import { getServiceSecret } from "../config.js";

const TRANSCRIPT_CHAR_CAP = 3500;

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel> {
  const key = await getServiceSecret("GEMINI_API_KEY");
  return new GoogleGenerativeAI(key).getGenerativeModel({
    model: "gemini-2.5-flash-lite",
    generationConfig: { responseMimeType: "application/json" },
  });
}

interface SourceCall {
  id: string;
  transcript: string;
  industry: string | null;
  actualOutcome: string;
}

async function sampleSourceCalls(args: {
  organizationId: string;
  daysBack: number;
  industry: string | null;
  sampleSize: number;
}): Promise<SourceCall[]> {
  const since = new Date(Date.now() - args.daysBack * 24 * 60 * 60 * 1000);
  const rows = await prisma.callLog.findMany({
    where: {
      createdAt: { gte: since },
      transcript: { not: null },
      lead: {
        organizationId: args.organizationId,
        ...(args.industry ? { industry: args.industry } : {}),
      },
    },
    orderBy: { createdAt: "desc" },
    take: args.sampleSize * 3, // oversample so we can pick a balanced mix
    select: {
      id: true,
      transcript: true,
      lead: {
        select: {
          industry: true,
          status: true,
          contact: { select: { deals: { where: { organizationId: args.organizationId }, orderBy: { updatedAt: "desc" }, take: 1, select: { stage: true } } } },
        },
      },
    },
  });
  const mapped: SourceCall[] = rows.map((r: typeof rows[number]) => {
    const stage = r.lead?.contact?.deals?.[0]?.stage;
    let actual = "OTHER";
    if (stage === "WON") actual = "WON";
    else if (stage === "LOST") actual = "LOST";
    else if (r.lead?.status === "QUALIFIED") actual = "QUALIFIED";
    else if (r.lead?.status === "DISQUALIFIED") actual = "REJECTED";
    return {
      id: r.id,
      transcript: (r.transcript ?? "").slice(0, TRANSCRIPT_CHAR_CAP),
      industry: r.lead?.industry ?? null,
      actualOutcome: actual,
    };
  });
  return mapped.slice(0, args.sampleSize);
}

interface ShadowEval {
  estOutcome: "BOOKED" | "QUALIFIED" | "REJECTED" | "NO_CHANGE" | "UNKNOWN";
  reason: string;
}

/** Null when Gemini fails or can't be read. Throws when `budget` allows no request. */
async function evalOne(
  budget: GeminiBudget,
  args: { organizationId: string; variantBody: string; transcript: string; actualOutcome: string },
): Promise<ShadowEval | null> {
  const sys = `You are simulating a sales call. Given an alternate AI prompt and the prospect's actual responses from a past call, predict whether the alternate prompt would have CHANGED the outcome. Reply ONLY with JSON: { "estOutcome": "BOOKED"|"QUALIFIED"|"REJECTED"|"NO_CHANGE"|"UNKNOWN", "reason": "1-sentence why" }.

Rules:
- Use the prospect's actual lines as ground truth — only the AI's behavior changes.
- "NO_CHANGE" when the new prompt would land in the same outcome bucket.
- Be conservative — prefer NO_CHANGE / UNKNOWN over speculative wins.`;
  const user = JSON.stringify({
    candidatePrompt: args.variantBody.slice(0, 4000),
    actualOutcome: args.actualOutcome,
    transcript: args.transcript,
  });
  await budget.next();
  try {
    const model = await getModel();
    const r = await model.generateContent([{ text: sys }, { text: user }]);
    await budget.record(geminiTokens(r, sys + user));
    const txt = r.response.text().trim();
    const parsed = JSON.parse(txt) as ShadowEval;
    if (!parsed?.estOutcome) return null;
    return parsed;
  } catch (err) {
    logger.warn(
      { organizationId: args.organizationId, err: describeVendorError(err) },
      "[promptShadow] eval failed",
    );
    return null;
  }
}

/** `budget` holds one request for each call of the run's sample. */
export async function runShadow(
  shadowRunId: string,
  budget: GeminiBudget,
): Promise<{ status: "COMPLETED" | "FAILED"; total: number }> {
  const run = await prisma.promptShadowRun.findUnique({ where: { id: shadowRunId } });
  if (!run) return { status: "FAILED", total: 0 };

  await prisma.promptShadowRun.update({
    where: { id: run.id },
    data: { status: "RUNNING", startedAt: new Date() },
  });

  const variant = await prisma.promptVariant.findFirst({
    where: { id: run.variantId, organizationId: run.organizationId },
  });
  if (!variant) {
    await prisma.promptShadowRun.update({
      where: { id: run.id },
      data: { status: "FAILED", errorMessage: "variant_not_found", completedAt: new Date() },
    });
    return { status: "FAILED", total: 0 };
  }

  const sources = await sampleSourceCalls({
    organizationId: run.organizationId,
    daysBack: run.daysBack,
    industry: run.filterIndustry,
    sampleSize: run.sampleSize,
  });
  if (!sources.length) {
    await prisma.promptShadowRun.update({
      where: { id: run.id },
      data: { status: "COMPLETED", errorMessage: "no_source_calls", completedAt: new Date() },
    });
    return { status: "COMPLETED", total: 0 };
  }

  let booked = 0, qualified = 0, rejected = 0, nochange = 0;
  for (const src of sources) {
    // A run outlives the request that started it; stop sending transcripts (CAL-070).
    if (await isOrgBlocked(run.organizationId)) {
      if (await isOrgClosed(run.organizationId)) break;
      // A partial result must not read as a completed run (CAL-124).
      await prisma.promptShadowRun.update({
        where: { id: run.id },
        data: { status: "FAILED", errorMessage: "organization_blocked", completedAt: new Date() },
      });
      return { status: "FAILED", total: 0 };
    }
    let ev: ShadowEval | null;
    try {
      ev = await evalOne(budget, {
        organizationId: run.organizationId,
        variantBody: variant.body,
        transcript: src.transcript,
        actualOutcome: src.actualOutcome,
      });
    } catch (err) {
      if (!(err instanceof QuotaExceededError)) throw err;
      await prisma.promptShadowRun.update({
        where: { id: run.id },
        data: { status: "FAILED", errorMessage: "ai_limit_reached", completedAt: new Date() },
      });
      return { status: "FAILED", total: 0 };
    }
    if (!ev) continue;
    try {
      await prisma.promptShadowResult.create({
        data: {
          shadowRunId: run.id,
          sourceCallLogId: src.id,
          estOutcome: ev.estOutcome,
          reason: ev.reason?.slice(0, 1000),
          actualOutcome: src.actualOutcome,
        },
      });
      if (ev.estOutcome === "BOOKED") booked++;
      else if (ev.estOutcome === "QUALIFIED") qualified++;
      else if (ev.estOutcome === "REJECTED") rejected++;
      else if (ev.estOutcome === "NO_CHANGE") nochange++;
    } catch {
      /* unique-conflict on re-run; skip */
    }
  }

  await prisma.promptShadowRun.update({
    where: { id: run.id },
    data: {
      status: "COMPLETED",
      completedAt: new Date(),
      totalRuns: booked + qualified + rejected + nochange,
      estBooked: booked,
      estQualified: qualified,
      estRejected: rejected,
      estNoChange: nochange,
    },
  });
  return { status: "COMPLETED", total: booked + qualified + rejected + nochange };
}
