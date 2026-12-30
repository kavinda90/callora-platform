# CAL-298 security review: busy instead of an error when a call is claimed

**Verdict: PASS WITH NOTES.** Nobody can be called twice because of this change. Fix finding 1 before go-live, better before merging, because it is one line: a campaign can go round without end and use up the spending limit without making a call.

Branch `cal-298-busy-claims`, commit 44d4642, reviewed 2026-12-29 against `origin/cal-289-line-cost`.
Run: all tests of calling-service (1,794), campaign-service (646), notification-service (2,724) and the root tests (1,782), all pass; type check of calling-service, clean.
Not run: the changed check with 20 simultaneous calls. It needs a real database, so how often the database is too busy, and how Prisma behaves then, comes from reading.

## What was checked

| Question | Result |
|---|---|
| Can someone be called twice? | No. Vapi is asked only after the claim has answered, so an error there means that no call was sent |
| The error comes although the claim was saved | Also no second call. The claim and the lead's raised attempt number stay, so asking again is refused. The sweep then marks the call as unknown. The price is one call that isn't made |
| Is only the claim covered? | Yes. The same error while a call's result is saved, after Vapi was asked, isn't turned into "busy" |
| Usage unit | Rolled back with the claim. The test shows that none is taken |
| Campaign | Hands the job back and asks again after 30 seconds. See 1 |
| Follow-up run | Stops for now and says that calls aren't available. Leads stay due |
| Outreach | As before: any 503 is tried again later |
| Demo page | "Nobody was called: calls can't be placed right now. Try again in a few minutes." That is true, and better than the general error before |
| Logs | No phone number: only the code decides |

## Findings

### 1. Medium: a campaign can go round without end, and each round costs 50 cents of the limit
`services/calling-service/src/services/vapi.ts:368`, `services/campaign-service/src/workers/campaignWorker.ts:409`

Before each claim, 50 cents of the customer's spending limit are reserved, and they aren't given back when the claim fails. "Busy" is the one answer after which a campaign tries again for ever. When Vapi itself is busy that is fine: calling-service remembers it and refuses the next requests before it reserves anything. For the database nothing is remembered, so every round reserves again.
Before this change the answer was an error, and the campaign stopped after 20 rounds that did nothing.
*Scenario:* for a large customer, the claim always takes longer than the database allows. Adding up the month's minutes inside the claim makes that possible (CAL-306). The campaign stays at its first lead and reserves $1 a minute. After about 100 minutes the standard limit of $100 a day is reached. The customer reads that the spending limit is used up, although nobody was called, and AI and other calls are paused as well. A trial isn't affected, because its calls take nothing from its money.
*Fix:* throw `new VapiCallError("unavailable", err)` instead of `VapiBusyError`. The campaign then also waits and tries again, but stops after 20 rounds with a true reason. Pass on only the code, as now. Also give the 50 cents back, which is safe when no transaction was started or it was rolled back; billing-service already has a route for that (`/internal/spend-cap/release`).

### 2. Low: the changed check proves a little less
`tests/integration/repeat-calls.check.mjs:717`

It still proves the main thing: exactly one answer 200, one request to Vapi and one unit used. But now up to 19 requests may answer 503. Those never reached the comparison of numbers, so on a very busy machine the check could pass without testing the lock.
*Fix:* ask again for every 503, one after the other, and expect 409 each time. Then all 19 are refused for the right reason, and the check also proves that asking again is safe, which this change relies on.

## Do the tests prove what they say?

The new unit test does: busy, nothing claimed, charged or sent, the lead unchanged, and the next request makes one call. It doesn't look at the spending limit, so it doesn't show finding 1. Not tested: the error although the claim was saved. An existing test in campaign-service confirms the endless waiting: "the run waits, however long that lasts".

## Summary for the human

If the database is overloaded, a campaign now waits and tries again instead of skipping the person, and nobody is called twice. One thing needs a small correction: if the overload lasts, the campaign tries for ever, and each try uses up 50 cents of the customer's daily limit without a call. It should stop after 20 tries, as in other cases, and give the money back.

## After the review (main session)

- **1:** fixed: the answer is `vendor_unavailable`, so a campaign stops after 20 empty rounds. Giving the reservation back is CAL-307: a trial's calls reserve nothing, so a plain release would give a trial money.
- **2:** fixed: every 503 is asked again and must then be refused.

Not rechecked by the reviewer.
