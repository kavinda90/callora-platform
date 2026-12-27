// A number nobody can read, or in a country we don't call, is not an opt-out, so never word it as one (CAL-097).
export const INVALID_PHONE_LABEL = "Phone number can't be called";

export const INVALID_PHONE_STYLE = "bg-amber-50 text-amber-700 ring-1 ring-amber-200 ";

/** A call log's status, as shown to the customer. */
export function callStatusText(status: string): string {
  return status === "BLOCKED_INVALID_PHONE" ? INVALID_PHONE_LABEL : status;
}
