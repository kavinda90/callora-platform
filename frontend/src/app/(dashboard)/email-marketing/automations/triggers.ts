export const TRIGGER_LABELS = {
 LEAD_QUALIFIED: "A lead is qualified",
 DEAL_WON: "A deal is won",
 CONTACT_CREATED: "A contact is added",
 CAMPAIGN_COMPLETE: "An email campaign finishes",
} as const;

export type Trigger = keyof typeof TRIGGER_LABELS;

/** What a branch can ask about. The server takes only these. */
export const BRANCH_FIELDS = {
 businessName: "Business name",
 email: "Email address",
 tag: "Tag",
} as const;

/** Shown while the server answers that automations can't be turned on. */
export const UNAVAILABLE_NOTICE =
 "Automations can't send email yet. You can save drafts, but you can't turn them on.";
