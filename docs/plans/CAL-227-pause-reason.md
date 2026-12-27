# CAL-227 part 1: the page says why something was paused

## Acceptance criteria
1. The page of a cold email sequence, an outreach sequence or an email campaign that Callora paused says why and what to do.
2. If the customer paused it themselves, or did so after Callora, it says nothing.
3. The reason comes from the organisation's own audit rows. If they can't be read, the page opens without it.
4. Pausing and resuming an outreach sequence writes an audit row, as for the other two.

## Not in this change
- Automations: their emails are off, and the page says so. Their pauses are recorded for the whole organisation, not for one automation.
- Parts 2 and 3 of the item (another domain after a refused one; a check with a real Resend account) stay in the backlog.
