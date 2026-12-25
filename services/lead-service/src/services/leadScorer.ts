/**
 * Gemini lead scorer — Wave F1.
 *
 * Reads a Lead's enrichmentJson + intent events + Places review summary
 * and asks Gemini for an integer 0..100 + 1-sentence reason. The campaign
 * launcher dials high-score leads first.
 *
 * Falls back to a heuristic score (rating + review count + intent weight)
 * when Gemini is unavailable so dial ordering still improves over random.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { meterAndCharge, logger, prisma } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import type { Enrichment } from "./enrichment.js";
import { describeVendorError } from "../lib/vendorError.js";

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel | null> {
  try {
    const key = await getServiceSecret("GEMINI_API_KEY");
    if (!key) return null;
    return new GoogleGenerativeAI(key).getGenerativeModel({
      model: "gemini-2.5-flash-lite",
    });
  } catch {
    return null;
  }
}

interface ScoreInput {
  businessName: string;
  phone: string | null;
  notes: string | null;
  enrichment: Enrichment | null;
  recentIntent: Array<{ kind: string; weight: number }>;
}

export interface ScoreResult {
  score: number; // 0..100
  reason: string;
}

const SYSTEM = `You score a B2B sales lead 0-100 based on likely fit and
intent for an outbound cold call. Higher = warmer/more qualified.

Heuristics:
- Established business (good reviews, professional website)         +15..30
- Recent buying intent (website visit, email click, form fill)      +10..40
- Industry fit clearly evident                                       +5..15
- Strong, current online presence                                    +5..15
- Vague info, no website, generic name                               -10..-25
- Looks like franchise/big brand (will reject cold outreach)         -10..-20

Return ONLY JSON: {"score": <int 0-100>, "reason": "<one sentence>"}`;

function tokenEstimate(prompt: string, response: string): number {
  return Math.max(1, Math.ceil((prompt.length + response.length) / 4));
}

function heuristicScore(input: ScoreInput): ScoreResult {
  let s = 40;
  const reviews = input.enrichment?.reviewSummary;
  if (reviews?.rating && reviews.rating >= 4.0) s += 15;
  if (reviews?.count && reviews.count >= 50) s += 10;
  if (input.enrichment?.website?.title) s += 10;
  if (input.enrichment?.industry) s += 5;
  for (const i of input.recentIntent) s += Math.min(20, i.weight);
  s = Math.max(0, Math.min(100, s));
  return { score: s, reason: "heuristic — Gemini unavailable" };
}

export async function scoreLead(input: ScoreInput): Promise<ScoreResult> {
  const model = await getModel();
  if (!model) return heuristicScore(input);

  const facts: string[] = [`business: ${input.businessName}`];
  if (input.notes) facts.push(`notes: ${input.notes.slice(0, 400)}`);
  if (input.enrichment?.website?.title)
    facts.push(`website title: ${input.enrichment.website.title}`);
  if (input.enrichment?.website?.description)
    facts.push(`website desc: ${input.enrichment.website.description}`);
  if (input.enrichment?.industry)
    facts.push(`industry: ${input.enrichment.industry}`);
  if (input.enrichment?.reviewSummary)
    facts.push(
      `reviews: ${input.enrichment.reviewSummary.rating ?? "?"}★ (${input.enrichment.reviewSummary.count ?? "?"})`,
    );
  if (input.recentIntent.length) {
    facts.push(
      `recent intent: ${input.recentIntent
        .map((i) => `${i.kind}(${i.weight})`)
        .join(", ")}`,
    );
  }

  const prompt = `${SYSTEM}\n\nLead:\n${facts.join("\n")}\n\nJSON:`;

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const tokens =
      result.response.usageMetadata?.totalTokenCount ?? tokenEstimate(prompt, text);

    const cleaned = text.replace(/```json/g, "").replace(/```/g, "").trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : cleaned);
    const raw = Number(parsed.score);
    const score = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 50;
    const reason =
      typeof parsed.reason === "string" ? parsed.reason.slice(0, 240) : "";

    return { score, reason };
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err) },
      "[lead-scorer] Gemini failed — falling back to heuristic",
    );
    return heuristicScore(input);
  } finally {
    /* metering happens at the call site so we can charge the org id */
  }

  // Note: token charging is intentionally deferred to the caller because
  // GeminiService here doesn't know the organizationId. The lead route
  // wrapper does `meterAndCharge(orgId, 'GEMINI_TOKEN', est)` separately.
}

/**
 * Helper used by the route layer to charge tokens after a scoreLead call.
 */
export async function chargeScoreTokens(
  orgId: string,
  estTokens: number,
): Promise<void> {
  try {
    await meterAndCharge(orgId, "GEMINI_TOKEN", estTokens);
  } catch {
    /* metering failure is non-fatal */
  }
  void prisma; // keep module shape; quota/audit live elsewhere
}
