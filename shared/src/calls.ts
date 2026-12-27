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
