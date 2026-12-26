/**
 * Marketing email has no unsubscribe link or postal address yet, so campaigns
 * and automations stay off until CAL-127, CAL-157 and CAL-169 are done.
 * Constants in code, not settings, so nobody can switch them on before that.
 * `: boolean` keeps the code behind them compiled and checked.
 */
export const EMAIL_CAMPAIGNS_ENABLED: boolean = false;
export const EMAIL_AUTOMATIONS_ENABLED: boolean = false;
