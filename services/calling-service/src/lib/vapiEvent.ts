/** CAL-088, CAL-096 — reading what Vapi sends, by the names in its documentation. */

/** `transcript[transcriptType="final"]` is a transcript too. */
export const eventType = (event: any): string =>
  typeof event?.type === "string" ? event.type.replace(/\[.*$/, "") : "";

/** Whole seconds a call lasted, or null. Vapi documents its start and end, not a duration. */
export function callSeconds(source: any): number | null {
  const given = source?.durationSeconds ?? source?.call?.durationSeconds;
  if (typeof given === "number" && given > 0) return Math.round(given);
  const from = Date.parse(source?.startedAt ?? source?.call?.startedAt);
  const to = Date.parse(source?.endedAt ?? source?.call?.endedAt);
  return to > from ? Math.round((to - from) / 1000) : null;
}

/** The address for ending this call. Only one at Vapi, whatever the event says. */
export function controlUrl(call: any): string | null {
  const given: unknown = call?.monitor?.controlUrl;
  if (typeof given !== "string") return null;
  try {
    const url = new URL(given);
    return url.protocol === "https:" && !url.port && !url.username && !url.password && url.hostname.endsWith(".vapi.ai")
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** The customer's number on an event or a call, if it is a usable one. */
export function customerNumber(source: any): string | undefined {
  const number: unknown = source?.customer?.number ?? source?.call?.customer?.number;
  return typeof number === "string" && /^\+\d{8,15}$/.test(number) ? number : undefined;
}

/** How a call ended, as read from an end-of-call report or from the call itself. */
export interface VapiResult {
  status: "COMPLETED" | "NO_ANSWER" | "VOICEMAIL";
  transcript: string | null;
  summary: string | null;
  durationSeconds: number | null;
  cost: number | undefined;
  costBreakdown: object | undefined;
  vapiCostCents: number | null;
  geminiTokensIn: number | null;
  geminiTokensOut: number | null;
  customerNumber: string | undefined;
  /** When the call ended, in ms, if Vapi says. */
  endedAt: number | null;
  /** The AI used its do-not-call tool. Its request may have been lost, so the result counts too (CAL-285). */
  aiOptOut: boolean;
}

export const DO_NOT_CALL = "do_not_call";

function usedDoNotCall(source: any): boolean {
  const messages: unknown = source?.artifact?.messages ?? source?.messages;
  return Array.isArray(messages) && messages.some((m: any) =>
    Array.isArray(m?.toolCalls) && m.toolCalls.some((t: any) => t?.function?.name === DO_NOT_CALL));
}

/** The one reader of a result (CAL-210). */
export function readResult(source: any): VapiResult {
  const transcriptRaw = source?.transcript || source?.artifact?.transcript;
  const transcript: string | null = transcriptRaw
    ? typeof transcriptRaw === "string"
      ? transcriptRaw
      : JSON.stringify(transcriptRaw)
    : null;

  const reason = source?.endedReason || source?.call?.endedReason;
  let status: VapiResult["status"] = "COMPLETED";
  if (reason === "customer-did-not-answer" || reason === "ring-timeout") {
    status = "NO_ANSWER";
  } else if (reason === "voicemail") {
    status = "VOICEMAIL";
  }

  const endedAt = Date.parse(source?.endedAt ?? source?.call?.endedAt);
  return {
    status,
    transcript,
    summary: source?.analysis?.summary || source?.summary || null,
    durationSeconds: callSeconds(source),
    // Vapi reports the total cost in $; cents are for the rollup (Wave F7).
    cost: source?.cost ?? undefined,
    costBreakdown: source?.costBreakdown ?? undefined,
    vapiCostCents: typeof source?.cost === "number" ? Math.round(source.cost * 100) : null,
    geminiTokensIn: source?.costBreakdown?.llmPromptTokens ?? source?.usage?.promptTokens ?? null,
    geminiTokensOut: source?.costBreakdown?.llmCompletionTokens ?? source?.usage?.completionTokens ?? null,
    customerNumber: customerNumber(source),
    endedAt: Number.isNaN(endedAt) ? null : endedAt,
    aiOptOut: usedDoNotCall(source),
  };
}
