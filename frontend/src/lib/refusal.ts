/**
 * What to tell a customer about a refusal that the API answers in the same words
 * everywhere, without an explanation of its own (CAL-195). Undefined for all others.
 */
export function refusalText(status: number, data: { error?: unknown; status?: unknown } | null | undefined): string | undefined {
  if (status === 429 && (data?.error === "RATE_LIMITED" || data?.error === "Rate limit exceeded.")) {
    return "Too many requests at once. Please wait a minute and try again.";
  }
  if (status !== 402) return undefined;
  if (data?.status === "PAST_DUE") return "Your account is paused. An admin can open it again on the Billing page.";
  if (data?.status === "SUSPENDED" || data?.status === "CANCELED") return "Your account isn't active. Please contact support.";
  return undefined;
}
