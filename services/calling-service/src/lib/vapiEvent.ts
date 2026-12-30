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

/** Twilio's price for each started minute to the US and Canada. Vapi doesn't report it. */
const LINE_CENTS_PER_MINUTE = 1.4;
const lineCents = (seconds: number | null) => Math.ceil((seconds ?? 0) / 60) * LINE_CENTS_PER_MINUTE;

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
  /** The phone line included (CAL-289). */
  vapiCostCents: number | null;
  geminiTokensIn: number | null;
  geminiTokensOut: number | null;
  customerNumber: string | undefined;
  /** When the call ended, in ms, if Vapi says. */
  endedAt: number | null;
  /** The AI used its do-not-call tool. Its request may have been lost, so the result counts too (CAL-285). */
  aiOptOut: boolean;
  /** What the AI wrote when it used its call-back tool, "" without words. Null: not used (CAL-301). */
  callBackReason: string | null;
}

export const DO_NOT_CALL = "do_not_call";
export const CALL_BACK = "request_call_back";

/** The arguments of each use of a tool, as Vapi's result lists them. */
function toolUses(source: any, name: string): unknown[] {
  const messages: unknown = source?.artifact?.messages ?? source?.messages;
  if (!Array.isArray(messages)) return [];
  return messages
    .flatMap((m: any) => (Array.isArray(m?.toolCalls) ? m.toolCalls : []))
    .filter((t: any) => t?.function?.name === name)
    .map((t: any) => t.function.arguments);
}

function callBackReason(source: any): string | null {
  const uses = toolUses(source, CALL_BACK);
  if (!uses.length) return null;
  const reasons = uses.map((args: any) => {
    try {
      const reason = (typeof args === "string" ? JSON.parse(args) : args)?.reason;
      return typeof reason === "string" ? reason.trim() : "";
    } catch {
      return "";
    }
  });
  return [...new Set(reasons.filter(Boolean))].join("\n");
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
    vapiCostCents: typeof source?.cost === "number" ? Math.round(source.cost * 100 + lineCents(callSeconds(source))) : null,
    geminiTokensIn: source?.costBreakdown?.llmPromptTokens ?? source?.usage?.promptTokens ?? null,
    geminiTokensOut: source?.costBreakdown?.llmCompletionTokens ?? source?.usage?.completionTokens ?? null,
    customerNumber: customerNumber(source),
    endedAt: Number.isNaN(endedAt) ? null : endedAt,
    aiOptOut: toolUses(source, DO_NOT_CALL).length > 0,
    callBackReason: callBackReason(source),
  };
}
