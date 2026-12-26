export const TRIGGER_LABELS = {
 LEAD_QUALIFIED: "A lead is qualified",
 DEAL_WON: "A deal is won",
 CONTACT_CREATED: "A contact is added",
 CAMPAIGN_COMPLETE: "A campaign finishes",
} as const;

export type Trigger = keyof typeof TRIGGER_LABELS;
