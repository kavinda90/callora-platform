import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { geminiTokens, timeVendorCall, type GeminiBudget } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { CircuitBreaker } from "../lib/circuitBreaker.js";
import { vendorFailure } from "../lib/vendorError.js";

export interface QualificationResult {
  sentiment: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  interestScore: number;
  summary: string;
  nextSteps: string;
  isQualified: boolean;
}

const geminiBreaker = new CircuitBreaker("gemini");

// Built per call: getServiceSecret caches the key for 60 seconds, so a rotation takes effect (CAL-073).
async function getModel(): Promise<GenerativeModel> {
  const key = await getServiceSecret("GEMINI_API_KEY");
  if (!key) {
    throw new Error("GEMINI_API_KEY is not configured for the platform.");
  }
  const genAI = new GoogleGenerativeAI(key);
  return genAI.getGenerativeModel({ model: "gemini-2.5-flash-lite" });
}

/** Records the tokens of every answer, also of one Google has blocked. */
async function callGemini(prompt: string, budget: GeminiBudget): Promise<string> {
  const model = await getModel();
  await budget.next();
  const result = await geminiBreaker.exec(() =>
    timeVendorCall("gemini", "generateContent", () => model.generateContent(prompt))
  );
  await budget.record(geminiTokens(result, prompt));
  return result.response.text(); // throws for a blocked answer
}

export class GeminiService {
  async qualifyLead(
    transcript: string,
    businessName: string,
    budget: GeminiBudget
  ): Promise<QualificationResult> {
    const prompt = `
      Analyze this sales call transcript with ${businessName}.

      TRANSCRIPT:
      ${transcript}

      Your task:
      1. Rate interest from 1-10.
      2. Summarize the discussion.
      3. Determine sentiment.
      4. Suggest next steps.
      5. Mark isQualified=true if interest > 6.

      Return ONLY valid JSON matching this interface:
      {
        "sentiment": "POSITIVE" | "NEGATIVE" | "NEUTRAL",
        "interestScore": number,
        "summary": "string",
        "nextSteps": "string",
        "isQualified": boolean
      }
    `;

    try {
      const text = await callGemini(prompt, budget);
      const cleanText = text
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();
      const answer = JSON.parse(cleanText) as QualificationResult;
      // Asked for 1 to 10, but nothing makes the model keep to it.
      const score = Number(answer.interestScore ?? NaN);
      if (!Number.isFinite(score)) throw new Error("no score in the answer");
      return { ...answer, interestScore: Math.min(10, Math.max(1, Math.round(score))) };
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err?.name === "QuotaExceededError" || err?.name === "VendorUnavailableError") throw error;
      // Per project rules, qualification must fail loud — don't fabricate.
      throw vendorFailure("AI service unavailable", error);
    }
  }
}
