/**
 * The columns of a call that a customer may get, for `select`. What the call cost
 * Callora (`CALL_COST_FIELDS`) goes to no customer page, answer or export (CAL-232).
 */
export const CUSTOMER_CALL_FIELDS = {
  id: true,
  leadId: true,
  duration: true,
  status: true,
  transcript: true,
  summary: true,
  createdAt: true,
  vapiCallId: true,
  outboundNumberId: true,
  outboundAreaCode: true,
  campaignId: true,
  promptVariantId: true,
  deletedAt: true,
} as const;

export const CALL_COST_FIELDS = ["cost", "costBreakdown", "vapiCostCents", "geminiTokensIn", "geminiTokensOut"] as const;

/** Until an outreach call has a result, its summary is our own note to match it by, with part of the script. */
export const OUTREACH_NOTE = "__outreach_recipient__:";

/** A call as a customer may see it: without our own note as its summary (CAL-280). */
export function customerCall<T extends { summary: string | null }>(call: T): T {
  return call.summary?.startsWith(OUTREACH_NOTE) ? { ...call, summary: null } : call;
}
