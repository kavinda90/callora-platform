# CAL-230 security review: "booked" in the reports counts the meetings that calls booked

**Verdict: PASS WITH NOTES.** The new reads stay within one organisation, and no call is counted twice. Two low findings: nothing in the app ever marks a meeting as cancelled, and the sub-query gets slow for a very large customer. Neither has to hold up the merge.

Branch `cal-230-booked`, commit `7df4c80` (PR 225, draft), reviewed 2026-12-30 against `cal-167-stuck-lead`.

Run: campaign (668 pass) and root tests (1,848); builds of `shared` and campaign-service; `tests/integration/campaign-isolation.check.mjs` on a throwaway Postgres of my own, with the new case (passed); the new query with made-up rows on the same database, to measure it. The database is removed.
Not run: other suites. In CI the images and the frontend had passed; the backend, migration and restart jobs were still pending.

## What was checked

| Question | Result |
|---|---|
| Customer separation, coaching | Calls are read through the lead's organisation, bookings by their own. |
| Customer separation, raw SQL | Calls come through `l."organizationId"`, and a booking must have the lead's organisation. The values are passed as parameters. |
| An old wrong link | The reports no longer go from the lead to its contact for "booked", so a wrong link there can't matter. A booking of another customer with the same call id isn't counted; the tests cover this, also on a real database. |
| A call counted twice | No. `EXISTS` and the set answer yes or no for each call. In the funnel the join for deals gives one row at most. |
| A booking under the wrong call | No. `vapiCallId` is unique, and `bookedByCallId` is written only by the booking tool, for its own call. The tool allows one confirmed meeting for each call. |
| `createdAt >= weekStart` on bookings | Right. The tool needs the call's row before it can book, and a call that was matched later gets its earlier dialling time. So no booking is older than its call. |
| Practice and demo calls | They never have a booking: a practice call writes none, and the tools refuse a demo. They still count as calls, as before. |
| Deleted calls | Unchanged: coaching leaves them out, the raw queries don't. An erased customer's calls lose their Vapi id, but these reports are made for trial and active customers only. |
| Coaching text for Gemini | It gets the new, more exact number. The prompt doesn't explain "booked". The comparison between people uses the qualified rate only. |
| Pages | The funnel's "Conv%" is qualified by dialled. The number of booked calls is shown on the funnel and coaching pages and in the weekly email. |
| `tests/contact-deals.test.ts` | The minimum went from 5 to 4 because one read of deals is gone. The rule itself is as strict as before. |

## Findings

### 1. Low: no meeting is ever marked as cancelled

`services/campaign-service/src/services/coachingAnalyzer.ts:72`, `services/campaign-service/src/workers/costRollupWorker.ts:54`, `services/campaign-service/src/workers/cohortFunnelWorker.ts:61`

All three leave out bookings with the status `CANCELED`. That is right, but no code sets this status. A meeting that is cancelled in Google Calendar, Outlook or by phone stays `CONFIRMED`.

*Scenario:* half of the booked meetings are cancelled before they take place. The reports count them all.

*Fix:* none in this branch. Record in the backlog that cancellations don't reach Callora. The heading "Booked" is true as it stands; the reports shouldn't be read as meetings that took place.

### 2. Low: the sub-query reads all of a customer's bookings for each call

`services/campaign-service/src/workers/cohortFunnelWorker.ts:59-62`, `services/campaign-service/src/workers/costRollupWorker.ts:52-55`

There is no index on `bookedByCallId`, so Postgres goes through every booking of the organisation once for each call. Measured with 20,000 bookings for one customer: 1.2 seconds for a day with 2,000 calls, and 12 seconds for a week with 14,000. The time grows with calls times bookings. Customers within today's plans, with 2,000 calls a month at most, are far below this.

*Scenario:* after a year or two, a few very large customers make the weekly job slow and put load on the database that all customers share.

*Fix, without a migration:* read the organisation's booked call ids once and join them, for example `LEFT JOIN (SELECT DISTINCT "bookedByCallId" FROM "CalendarBooking" WHERE "organizationId" = … AND status <> 'CANCELED') b ON b."bookedByCallId" = c."vapiCallId"`. Or add an index on `organizationId` and `bookedByCallId` with the next migration.

## Notes, not findings

- **Mixed numbers:** stored days and weeks keep the old meaning: won deals in the cost report, leads with an open or won deal in the other two. As leads were hardly ever linked to contacts, these were mostly 0, and Callora isn't live. After about 30 days the cost report shows only new days. Finished coaching digests stay as they are.
- **"Won" and "Qual" still belong to the lead:** each call to the same lead counts again, while "Booked" now belongs to the call. "Won" can therefore be higher than "Booked" in one row.

## Do the tests prove what they say?

Yes. The unit test and the check on the real database each have a booked call, a cancelled one, another customer's booking and a call without one, and expect exactly one. A call without a Vapi id is covered in the coaching test. No test has two bookings for one call, or a booking made after the week's end for a call in it; both are right by reading.

## Summary for the human

The reports now count the meetings that Callora's calls really booked, instead of guessing from deals. Customers' numbers stay apart; I checked this on a real database too. Callora doesn't learn when a meeting is cancelled later, so the number means "booked", not "took place". The calculation should be made faster before there are very large customers.

## After the review (main session)

- **1:** filed as CAL-316.
- **2:** fixed: both queries read the customer's booked call ids once.

Not rechecked by the reviewer.
