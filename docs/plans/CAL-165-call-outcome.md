# CAL-165 — A refusal on an outreach call is not a booking

## Criteria
1. "Not interested" and requests to stop are recognised before interest, and only in the person's own words and the summary.
2. "Booked" means a `CalendarBooking` made by that call. Interest without a booking stops the sequence, as it does today, but is not counted as booked.
3. notification-service accepts every result that calling-service sends (`OTHER` got a 400). A report that comes twice counts once, and an opt-out, reply or bounce is never overwritten.
4. A call refused for good (422) or by a do-not-call list stops the recipient. The trial's call limit pauses the sequence, so nothing starts by itself after an upgrade.
5. The same judgement is used for the prompt statistics.

## Accepted
- Words, not a model: an unclear answer counts as OTHER, and the sequence goes on.
- "Don't call me before nine" counts as a refusal. That errs on the side of not calling.
- Missing consent and the monthly quota are still asked again every 5 minutes. No call is made while they last.
- This doesn't put the number on a do-not-call list. End-of-call opt-outs are CAL-096.

## Log
- 2026-12-25 main session: built on top of CAL-081, no migration of its own.
