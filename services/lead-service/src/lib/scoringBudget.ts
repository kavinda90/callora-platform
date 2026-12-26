import { reserveGemini, refusalAnswer, logger, type GeminiBudget } from "@callora/shared";

/**
 * Reserves the money for up to `requests` lead scores. Null when refused, or when
 * the check can't be completed: the scores are then worked out without Gemini.
 */
export async function scoringBudget(
  organizationId: string,
  requests: number
): Promise<GeminiBudget | null> {
  try {
    return await reserveGemini(organizationId, { requests });
  } catch (err) {
    logger.warn(
      { organizationId, code: refusalAnswer(err)?.error ?? "check_failed" },
      "[lead-service] lead scores without Gemini"
    );
    return null;
  }
}
