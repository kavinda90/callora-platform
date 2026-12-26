/**
 * Cold-email Gemini helpers — Wave C.
 *
 *   generateOpener   — single conversational sentence per recipient,
 *                      cached for 30 days on ColdRecipient.vars.aiOpener
 *                      so re-renders / retries don't burn tokens.
 *   classifyReply    — bucket an inbound reply into one of:
 *                      INTERESTED | NOT_INTERESTED | OOO | UNSUBSCRIBE |
 *                      QUESTION | OTHER, plus a 1-sentence summary.
 *
 * Both call the same `gemini-2.5-flash-lite` model used by lead-service for
 * cost parity. Tokens are charged via `meterAndCharge('GEMINI_TOKEN', n)`.
 *
 * Failures fall back gracefully:
 *   - opener: if Gemini fails, returns null so render uses the raw template
 *     (no aiOpener interpolation). Send goes through.
 *   - classifier: if Gemini fails, returns OTHER + the raw body as summary
 *     so the reply is still recorded and surfaced for manual review.
 */

import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { meterAndCharge, logger } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { describeVendorError } from "./vendorError.js";

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel | null> {
  try {
    const key = await getServiceSecret("GEMINI_API_KEY");
    if (!key) return null;
    const genAI = new GoogleGenerativeAI(key);
    return genAI.getGenerativeModel({ model: "gemini-2.5-flash-lite" });
  } catch {
    return null;
  }
}

function tokenEstimate(prompt: string, response: string): number {
  return Math.max(1, Math.ceil((prompt.length + response.length) / 4));
}

// ---------------------------------------------------------------------
// Opener
// ---------------------------------------------------------------------

export interface OpenerContext {
  recipientEmail: string;
  // Free-form merge vars set at recipient creation: businessName, firstName,
  // industry, city, recentNews, etc. — anything the tenant uploaded.
  vars: Record<string, unknown>;
}

const OPENER_SYSTEM = `You write 1-sentence email openers for cold outreach.
Rules: peer-to-peer tone. Reference something specific from the context (a
business detail, recent news, location). NO greetings like "I hope this
finds you well". NO "I came across", "I noticed your business". Max 22 words.
No emojis. Lowercase casual is OK. Output the sentence and nothing else.`;

/** Null: Gemini couldn't be asked, so ask again next time. An empty answer was paid for: keep it. */
export async function generateOpener(
  ctx: OpenerContext,
  organizationId: string,
): Promise<string | null> {
  const model = await getModel();
  if (!model) return null;

  const facts: string[] = [];
  for (const [k, v] of Object.entries(ctx.vars)) {
    if (v === null || v === undefined || v === "") continue;
    if (k === "aiOpener") continue;
    facts.push(`${k}: ${String(v)}`);
  }
  if (!facts.length) return "";

  const prompt = `${OPENER_SYSTEM}\n\nContext:\n${facts.join("\n")}\n\nOpener:`;

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim().replace(/^["']|["']$/g, "");
    const tokens =
      result.response.usageMetadata?.totalTokenCount ??
      tokenEstimate(prompt, text);
    try {
      await meterAndCharge(organizationId, "GEMINI_TOKEN", tokens);
    } catch {
      /* metering failure is non-fatal for the send pipeline */
    }
    // Drop multiline outputs — opener should be one sentence.
    // By character: Postgres refuses half an emoji.
    return [...text.split(/\r?\n/)[0]].slice(0, 220).join("");
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err), organizationId },
      "[cold-ai] opener generation failed — sending without aiOpener",
    );
    return null;
  }
}

// ---------------------------------------------------------------------
// Reply classifier
// ---------------------------------------------------------------------

export type ReplyClass =
  | "INTERESTED"
  | "NOT_INTERESTED"
  | "OOO"
  | "UNSUBSCRIBE"
  | "QUESTION"
  | "OTHER";

export interface ClassifiedReply {
  classification: ReplyClass;
  summary: string;
}

const CLASSIFY_SYSTEM = `You classify a single inbound email reply to a cold
outbound message. Return strict JSON: {"classification":"INTERESTED|NOT_INTERESTED|OOO|UNSUBSCRIBE|QUESTION|OTHER","summary":"<one short sentence>"}.

Definitions:
- INTERESTED:    asks for a meeting, pricing, more info, or shows clear buying interest
- NOT_INTERESTED:declines, says "no thanks", "not a fit", "remove me from consideration"
- OOO:           auto-reply about being out of office, on leave, or unreachable
- UNSUBSCRIBE:   explicitly asks to be unsubscribed, removed, or to stop receiving emails
- QUESTION:      asks a clarifying question without committing either way
- OTHER:         anything else (forwards, signatures only, irrelevant)

Output ONLY the JSON. No prose.`;

export async function classifyReply(
  bodyText: string,
  organizationId: string,
): Promise<ClassifiedReply> {
  // Nothing to classify (inbound events carry no body), so incur no Gemini cost.
  if (!bodyText.trim()) return { classification: "OTHER", summary: "" };

  const model = await getModel();
  if (!model) {
    return {
      classification: "OTHER",
      summary: bodyText.slice(0, 200),
    };
  }

  const prompt = `${CLASSIFY_SYSTEM}\n\nReply:\n${bodyText.slice(0, 4000)}`;

  try {
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const tokens =
      result.response.usageMetadata?.totalTokenCount ??
      tokenEstimate(prompt, text);
    try {
      await meterAndCharge(organizationId, "GEMINI_TOKEN", tokens);
    } catch {
      /* non-fatal */
    }
    const cleaned = text.replace(/```json/g, "").replace(/```/g, "").trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : cleaned);
    const cls = parsed.classification as ReplyClass;
    const valid = [
      "INTERESTED",
      "NOT_INTERESTED",
      "OOO",
      "UNSUBSCRIBE",
      "QUESTION",
      "OTHER",
    ].includes(cls);
    return {
      classification: valid ? cls : "OTHER",
      summary: typeof parsed.summary === "string" ? parsed.summary.slice(0, 500) : "",
    };
  } catch (err) {
    logger.warn(
      { err: describeVendorError(err), organizationId },
      "[cold-ai] reply classification failed — defaulting to OTHER",
    );
    return {
      classification: "OTHER",
      summary: bodyText.slice(0, 200),
    };
  }
}
