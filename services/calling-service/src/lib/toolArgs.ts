/** Longer than anything a person says to one question, and what a note may hold. */
const MAX_LENGTH = 1_000;

export type ToolArgs = Partial<Record<string, string>>;

/**
 * What the AI sent for a tool, as the text the tools expect (CAL-043). It writes these
 * itself, so a list or an object can stand where a text belongs: a list of texts is
 * joined, and anything else is left out, as if it hadn't been sent.
 */
export function toolArgs(raw: unknown): ToolArgs {
  let sent = raw;
  if (typeof raw === "string") {
    try {
      sent = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (typeof sent !== "object" || sent === null || Array.isArray(sent)) return {};
  const args: ToolArgs = {};
  for (const [name, value] of Object.entries(sent)) {
    const parts: unknown[] = Array.isArray(value) ? value : [value];
    if (!parts.length || !parts.every((part) => ["string", "number", "boolean"].includes(typeof part))) continue;
    // Postgres can't store a NUL character, or half an emoji where the text is cut.
    args[name] = parts.join(", ").replace(/\0/g, "").trim().slice(0, MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, "");
  }
  return args;
}
