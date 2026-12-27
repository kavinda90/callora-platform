/**
 * What a branch of an automation can ask about (CAL-200). No trigger that can
 * start a run passes data of its own yet, so these are the contact's; `email` is the
 * address the run writes to. The builder page offers the same list.
 */
import { MAX_FIELD } from "./mergeTags.js";

export const BRANCH_FIELDS = ["businessName", "email", "tag"] as const;

/** Null, or what is wrong with it. */
export function conditionProblem(condition: { field?: unknown; value?: unknown }): string | null {
  if (!(BRANCH_FIELDS as readonly unknown[]).includes(condition.field)) {
    return "a condition can only use the business name, the email address or a tag.";
  }
  const { value } = condition;
  if (typeof value !== "string" || !value.trim()) return "the condition needs a value.";
  if (value.length > MAX_FIELD) return `the condition's value is too long. Use ${MAX_FIELD} characters or fewer.`;
  return null;
}

const plain = (text: unknown) => String(text ?? "").trim().toLowerCase();

/** Capitals and spaces around the text don't count. `context` is for a run's own data. */
export function branchMatches(
  condition: { field: string; op: string; value: string },
  contact: { businessName: string; email: string | null; tags: string[] } | null,
  context: Record<string, unknown>,
): boolean {
  if (condition.op !== "=") return false;
  const wanted = plain(condition.value);
  if (condition.field === "tag") return !!contact?.tags.some((tag) => plain(tag) === wanted);
  const value = condition.field === "businessName" ? contact?.businessName : context[condition.field];
  return plain(value) === wanted;
}
