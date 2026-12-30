/** Longer than anything a person says to one question, and what a note may hold. */
const MAX_LENGTH = 1_000;

export type ToolArgs = Partial<Record<string, string>>;

/**
 * What the AI sent for a tool, as the text the tools expect (CAL-043). It writes these
 * itself, so a list or an object can stand where a text belongs: such a value is left
 * out, as if it hadn't been sent.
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
    if (!["string", "number", "boolean"].includes(typeof value)) continue;
    // Postgres can't store a NUL character.
    args[name] = String(value).replace(/\0/g, "").trim().slice(0, MAX_LENGTH);
  }
  return args;
}
