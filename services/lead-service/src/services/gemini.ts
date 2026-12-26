import { GoogleGenerativeAI, type GenerativeModel } from "@google/generative-ai";
import { meterAndCharge, recordUsage, timeVendorCall, logger } from "@callora/shared";
import { getServiceSecret } from "../config.js";
import { CircuitBreaker } from "../lib/circuitBreaker.js";
import { describeVendorError, vendorFailure } from "../lib/vendorError.js";

export interface QualificationResult {
  sentiment: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  interestScore: number;
  summary: string;
  nextSteps: string;
  isQualified: boolean;
}

interface GenerateResult {
  response: {
    text: () => string;
    usageMetadata?: {
      totalTokenCount?: number;
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  };
}

function tokensUsed(prompt: string, responseText: string, result: GenerateResult): number {
  const meta = result?.response?.usageMetadata;
  const total =
    meta?.totalTokenCount ??
    (meta?.promptTokenCount ?? 0) + (meta?.candidatesTokenCount ?? 0);
  if (typeof total === "number" && total > 0) return total;
  return Math.max(1, Math.ceil((prompt.length + (responseText?.length ?? 0)) / 4));
}

// No limit here, unlike meterAndCharge: the tokens are spent, and counting them
// is what makes the next check refuse. A failed write keeps the result.
async function recordTokens(organizationId: string, tokens: number): Promise<void> {
  try {
    await recordUsage(organizationId, "aiToken", tokens);
  } catch (err) {
    logger.error(
      { organizationId, tokens, err: (err as Error)?.name },
      "[lead-service] Gemini tokens not recorded"
    );
  }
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

/** `record` gets the tokens of every answer, also of one Google has blocked. */
async function callGemini(
  prompt: string,
  record?: (tokens: number) => Promise<void>
): Promise<{ text: string; result: GenerateResult }> {
  const model = await getModel();
  const result = (await geminiBreaker.exec(() =>
    timeVendorCall("gemini", "generateContent", () => model.generateContent(prompt))
  )) as unknown as GenerateResult;
  let text = "";
  try {
    text = result.response.text(); // throws for a blocked answer
  } finally {
    await record?.(tokensUsed(prompt, text, result));
  }
  return { text, result };
}

export class GeminiService {
  async generateSearchQueries(
    userPrompt: string,
    organizationId?: string
  ): Promise<string[]> {
    const prompt = `
      You are a B2B Sales assistant.
      User request: "${userPrompt}"

      Extract the best search terms to find these businesses on Google Maps.
      Return strictly a JSON array of strings. Example: ["plumbers in Austin", "emergency plumbing services Austin"]
    `;

    try {
      const { text, result } = await callGemini(prompt);
      if (organizationId) {
        await meterAndCharge(
          organizationId,
          "GEMINI_TOKEN",
          tokensUsed(prompt, text, result)
        );
      }
      const cleanText = text
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();

      const jsonMatch = cleanText.match(/\[.*\]/s);
      const jsonStr = jsonMatch ? jsonMatch[0] : cleanText;

      return JSON.parse(jsonStr);
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err?.name === "QuotaExceededError" || err?.name === "VendorUnavailableError") throw error;
      logger.error({ err: describeVendorError(error) }, "[lead-service] Gemini search-query error");
      return [userPrompt];
    }
  }

  async filterLeads(
    leads: Array<{ id: string; name?: string; rating?: number; userRatingCount?: number; types?: string[]; address?: string }>,
    userPrompt: string,
    organizationId?: string
  ): Promise<string[]> {
    if (leads.length === 0) return [];

    const minimalLeads = leads.map((l) => ({
      id: l.id,
      name: l.name,
      rating: l.rating,
      reviews: l.userRatingCount,
      types: l.types,
      address: l.address,
    }));

    const prompt = `
      You are a Data Filter.
      User Criteria: "${userPrompt}"

      Input Data:
      ${JSON.stringify(minimalLeads)}

      Task:
      Return a JSON array of IDs for the items that match the user's criteria.
      If the criteria matches (e.g. review count, rating, type, location), keep it.
      If the criteria is vague or impossible to check, keep it.

      Return format: ["id1", "id2"]
    `;

    try {
      const { text, result } = await callGemini(prompt);
      if (organizationId) {
        await meterAndCharge(
          organizationId,
          "GEMINI_TOKEN",
          tokensUsed(prompt, text, result)
        );
      }
      const cleanText = text
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();

      const jsonMatch = cleanText.match(/\[.*\]/s);
      const jsonStr = jsonMatch ? jsonMatch[0] : cleanText;

      return JSON.parse(jsonStr);
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err?.name === "QuotaExceededError" || err?.name === "VendorUnavailableError") throw error;
      logger.error({ err: describeVendorError(error) }, "[lead-service] Gemini filtering error");
      return leads.map((l) => l.id);
    }
  }

  async qualifyLead(
    transcript: string,
    businessName: string,
    organizationId?: string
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
      const { text } = await callGemini(prompt, (tokens) =>
        organizationId ? recordTokens(organizationId, tokens) : Promise.resolve()
      );
      const cleanText = text
        .replace(/```json/g, "")
        .replace(/```/g, "")
        .trim();
      return JSON.parse(cleanText);
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err?.name === "QuotaExceededError" || err?.name === "VendorUnavailableError") throw error;
      // Per project rules, qualification must fail loud — don't fabricate.
      throw vendorFailure("AI service unavailable", error);
    }
  }
}
