# CAL-289 security review: a call's cost includes the phone line

**Verdict: PASS.** It can be merged. The figure is never charged to a customer or shown to one, and nothing adds the phone line twice. Two small notes are below.

Branch `cal-289-line-cost`, commit 7fbff6e, reviewed 2026-12-29 against `origin/cal-254-webhook-owners`.
Run: all tests of calling-service (1,793), crm-service (397, and 5 skipped), campaign-service (646), billing-service (941) and the root tests (1,782), all pass; type checks of the four services, clean.
Not run: the frontend's type check (its packages aren't installed here), and anything against a real database.
Not checked: Twilio's price of 1.4 cents, and that Vapi's price leaves the line out. Both come from the code's comments. Kavinda can compare them with the two bills after the test call.

## What was checked

| Question | Result |
|---|---|
| Charged to a customer? | No. What goes to Stripe is a separate counter (`vapiSpendCents`), which nothing fills. The spending limit takes a fixed 50 cents per call and doesn't read this figure |
| Shown to a customer? | No. Customers' pages, answers and the export use a fixed list of columns without it, and a test fails if one reads it. It is shown only in the admin area |
| Added twice? | No. The line is added in one place, where the result is read. The nightly rollup and the margin report only add up the stored figure. The number's monthly rent, which the margin report takes off too, is a different cost |
| Repeated and late reports | The figure is replaced, not added to. The report and the timer use the same reader, so both give the same amount. See 1 for one rare case |
| Vapi gives no price yet | Nothing is stored, as before, so a line cost alone never looks like the whole cost |
| Practice calls | Stay at 0 |
| Trial alert | Starts at practically the same price. For a two-minute call it was 27.5 cents from Vapi and is now 27.7. For a call of up to one minute it is 29.1, which is right, because its line costs less |
| Rounding | The sum is rounded once, at most half a cent off per call. That evens out over many calls |

## Findings

### 1. Low: a later report without a length takes the line off again
`services/calling-service/src/lib/vapiEvent.ts:114`

If a second report has a price but no length, the stored length stays, but the cost is worked out without the line. The figure is then 1.4 cents a minute too low, as it was for every call until now.
*Fix:* nothing urgent. When saving, keep the stored cost if the new result has no length.

### 2. Low: calls that nobody answers may get a line cost
`services/calling-service/src/lib/vapiEvent.ts:18`

The line is added whenever the result has a length, also for "no answer". If Vapi counts the ringing as length, such a call gets 1.4 cents, although the phone company normally doesn't charge for it. The test for "no answer" has no length, so it doesn't settle this. I haven't seen a real result.
*Fix:* look at one unanswered call when real calls are made. If it has a length, leave the line out for `NO_ANSWER`.

## Do the tests prove what they say?

Yes. I worked out each changed amount from the price and the length in its test, and they are right: for example 12 cents and 61 seconds are 12 + 2.8 = 14.8, so 15, and 12.3 cents and 30 seconds are 13.7, so 14. The new test covers the edge between 60 and 61 seconds and a missing price.
The trial alert test now says that the call took 120 seconds. That is needed, because the line depends on the length, and it still checks one price on each side of the limit (27 and 28 cents).
Not tested: a repeated report without a length (finding 1).

## Recheck of CAL-254 (930f60d)

**PASS WITH NOTES.** It can be merged.

| Finding | Now |
|---|---|
| 1. Former admin's Zapier webhook | Solved: a warning appears if the webhook is older than the last time an admin's leaving removed the Zapier key. Another customer's record and a member's change don't count, with tests. The team page's text is now true |
| 2. Missing audit rows | Solved: adding a webhook or changing one is saved together with its audit row or not at all. "Not recorded" gives advice too. Still open (Low): sending the same address again through the API counts as choosing it. No test makes the audit row fail |
| 3. Operators | Solved: refused, with a test |
| 4. Leaked address | The text is right now. Replacing the address is filed with CAL-305 |

New, Low (`services/crm-service/src/lib/webhookOwners.ts:76`): the warning can't be ticked off. A customer who has checked an old Zapier webhook sees it for good, and after a while nobody looks. *Fix:* a "Checked, keep it" button that writes an audit row, which the list then counts.

## Summary for the human

Your profit reports now include what the phone line costs, so they are no longer too good. Customers don't see this figure and don't pay by it. After the test call, please compare one call with the bills from Vapi and Twilio, because the price per minute in the code is an assumption until then. The warning about old Zapier webhooks works and is ready to merge.

## After the review (main session)

The two Low findings are filed in CAL-306, the new one from the CAL-254 recheck in CAL-305.
