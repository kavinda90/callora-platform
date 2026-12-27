/**
 * Marketing email has no unsubscribe link or postal address yet, so campaigns
 * and automations stay off until CAL-127, CAL-128, CAL-140, CAL-157 and CAL-169
 * are done, and automations also until CAL-213 is. Constants in code, not settings, so nobody can switch them on before
 * that. `: boolean` keeps the code behind them compiled and checked.
 *
 * Switching automations on connects no trigger: none passes an address yet, and
 * connecting one starts new emails, so it needs the owner's approval, its own
 * backlog item and a rule against starting twice for one person (CAL-201).
 *
 * While they are off, `marketingReset.ts` stops old campaigns, runs and active
 * automations every minute. That must have been live before one is turned on:
 * never in the same deploy, or old automations start by themselves.
 */
export const EMAIL_CAMPAIGNS_ENABLED: boolean = false;
export const EMAIL_AUTOMATIONS_ENABLED: boolean = false;
