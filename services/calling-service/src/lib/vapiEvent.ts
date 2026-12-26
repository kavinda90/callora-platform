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
