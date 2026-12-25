# CAL-171 — The retry settings of a campaign are used

## Criteria
1. After no answer or voicemail a lead becomes due after the campaign's `retryDelayHours`, not at once. Start doesn't call it before then, and the follow-ups page shows it.
2. At most `maxRetryAttempts` retries after the first call, then the lead stays CALLED. 0 means no retries.
3. The settings route accepts only the form's ranges.

## Not included
- "Interested lead → follow-up after N days" on the settings page still does nothing. Scheduling it would change what customers see on a qualified lead, and is a product decision.
- Retries are still started by hand from the follow-ups page.

## Log
- 2026-12-25 main session: built on top of CAL-164, no migration of its own. The unused `computeNextLeadState` is gone.
