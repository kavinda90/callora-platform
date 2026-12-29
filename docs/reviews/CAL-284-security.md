# CAL-284 security review: call minutes per month

**Verdict: PASS WITH NOTES.** It can be merged: the limit holds for every call, for the right customer, and a refusal undoes the claim. Do findings 1 to 3 before the first paying customer.

Branch `cal-284-call-minutes`, commit 9821bfd, reviewed 2026-12-29 against `origin/cal-283-no-recording` (generated Prisma files left out).
Run: `callClaim.test.ts` and `demoCall.test.ts`, 220 tests, all pass, in a copy outside the repository. The same copy was used to break the check on purpose (see the table). The full suites and type checks were run by the author, not here. No database, no vendor request, no `.env` file: the cost of the query is read from the schema and migrations, **not measured**.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation of the sum | Correct. Subscription and calls are both looked up with the claim's `organizationId`. Calls are matched through their lead's organisation |
| Does every call pass it? | Yes. Campaigns, retries, follow-ups, outreach and demo calls all use `placeCall`, then `claimCall`, then `takeUnits` |
| Calls claimed at the same moment | Claims take turns on the usage row, because the sum comes after the charge. A running call still counts as 0 (finding 4) |
| Length saved late or never | A lost report is read from Vapi from 15 minutes on. A call that Vapi doesn't know is given up after a day and counts as 0. A result without start and end also counts as 0 |
| Deleted leads and campaigns | Still counted: the filter on the lead doesn't look at `deletedAt`. Call logs marked deleted would drop out, but no route marks them |
| Changing plan | The new tier applies at once to the whole month's minutes, in both directions. A new month is the only reset |
| Month and time zone | Same start as `currentPeriod` for the call quota. A call belongs to the month in which it began |
| Trial | Its own limits stay. If a trial had a paid tier, both limits would apply. FREE and ENTERPRISE have none here, as decided. An operator's free access on the FREE plan is limited by its 25 calls |
| Overdue, suspended, closed | Refused earlier, by `prepareDial` and again by `chargeInTx` |
| What a refusal undoes | Usage unit, attempt, lead status and attempt count, in one transaction; tested. The spend-cap reservation is not undone (finding 1) |
| Campaigns and postponed calls | The campaign pauses and doesn't start again by itself. Its reason is incomplete (finding 3) |
| Follow-ups | The run stops with `quota`; the leads stay due |
| Outreach sequences | Asked again every 5 minutes (finding 1) |
| Demo page | Refused with a correct text |
| Would the tests notice? | Yes. Removing the call, the organisation, the month or the exact limit each makes a test fail |
| Secrets, webhooks, do-not-call, consent, call hours, raw SQL, off-limits files | Not changed |

## Findings

### 1. Medium: an outreach sequence keeps asking, and each refusal uses up the spend cap
`services/notification-service/src/workers/outreachOrchestratorWorker.ts:136-144`, `services/calling-service/src/services/vapi.ts` (`assertCanDial`, before `claimCall`).

The orchestrator pauses a sequence for `trial_call_cap_exceeded` and `spend_cap_exceeded`, but not for `quota_exceeded`. That falls through to "retry" in 5 minutes, without an end. Each try first reserves 50 cents of the customer's spend cap, which is never given back, and only then is refused.

Scenario: a Starter customer has used 600 minutes and a sequence has people due for a call. With the default cap of $100 a day, 200 refusals use it up without one call. Then the customer's other work under the cap stops too, and the sequence is paused with "your spending limit was reached", which is not the cause. The people due also take places in the scan shared by all customers.

The call quota has the same gap already; this branch adds a second and likelier way into it. The plan's "a campaign pauses" is not true for sequences.

Fix: pause the sequence on `quota_exceeded`, with a reason of its own (and the existing one when `blocked`). Also check the minutes before `reserveSpend`, and keep the check in the claim.

### 2. Medium: practice calls in sandbox mode use up the minutes
`services/calling-service/src/services/planMinutes.ts:24-27`, `services/calling-service/src/services/vapi.ts:389`.

A sandbox call reaches nobody and takes no usage unit, but its call log gets an invented length of 60 to 149 seconds. The sum counts it. New organisations start in sandbox mode, and an admin can switch it on later.

Scenario: a Starter customer tries out a campaign of about 350 leads in sandbox mode. That is about 600 invented minutes, and every real call is refused for the rest of the month. This is a paying customer refused for something that cost nothing. Practice calls are refused as well once the minutes are used.

Fix: leave out logs whose `vapiCallId` starts with `sandbox_` (take care that rows without an id are handled), and skip the check when `units` is 0. Add a test.

### 3. Medium: the customer isn't told about the minutes where it matters
- `services/campaign-service/src/lib/stopReason.ts:9`: a campaign paused for minutes says "your plan's calls for this month are used up". The customer may have hundreds of calls left.
- `frontend/src/components/choose-plan.tsx:43`: the page where a plan is bought names calls and leads, but not the minutes. Only the two public price pages do.
- `frontend/src/app/page.tsx:53` and `frontend/src/components/marketing/FAQ.tsx:26`: the answer about the price says that a plan has a set number of calls and leads, without minutes.
- Minutes used are shown nowhere (already CAL-289).

Fix: name call minutes in the pause reason, on the plan choice and in the FAQ answer.

### 4. Low: running calls count as nothing
`services/calling-service/src/services/planMinutes.ts:24-28`.

The overrun is five minutes for each call still open. Normally that is small, because Vapi limits how many calls run at once. But if reports stop arriving, calls keep the length 0 until the timer has read them (100 per round, every 5 minutes), and a campaign goes on dialling meanwhile. The call quota and the spend cap still limit it.

Fix, if wanted: count each `IN_PROGRESS` call that is not sandbox as five minutes.

### 5. Low: the sum runs while the claim holds its locks
`services/calling-service/src/services/callClaim.ts` (`takeUnits`).

It runs for every call while the customer's usage row, and for a campaign the campaign row, is locked. Indexes exist: `Lead(organizationId, score)`, only in a migration and not in `schema.prisma`, and `CallLog(leadId, createdAt)`. The work grows with all leads the customer ever had, not with this month's calls. At plan sizes that should be fine. If it became slow, the transaction would time out and the call would not be made, so it fails safe. The price would be delays for that one customer.

Fix: none now. Watch the existing `slow_query` log for `CallLog.aggregate`. A counter of seconds on the usage row would remove the question.

### 6. Low: tests
No test covers sandbox calls, a refused outreach call or a refused demo call for minutes. `outreachCallSteps.test.ts:123` expects the retry of finding 1 and has to change with it. The fake database in `closedOrgDb.ts` always answers "no minutes used", so tests built on it can't notice this check.

## Price page
The numbers agree with D-034 on both public pages: 600 and 2,000 minutes. "500 calls (600 minutes)/mo" could be read as a promise of both; "up to 600 minutes", as on the homepage, is clearer.

## Summary
The limit does what was approved. No customer's calls count for another, no path places a call without it, and deleting leads or changing plan doesn't reset it. What is refused is rolled back, except the spend-cap reservation. The notes are about customers who reach the limit: a sequence keeps asking and uses up their spending limit, practice calls eat real minutes, and the pause message gives the wrong reason. None of them lets a customer spend more of Callora's money, so they don't block the merge, but they would hit paying customers.

## After the review (main session)

Not rechecked by the reviewer.

- 1: an outreach sequence pauses with its own reason, and the minutes are checked before the spend cap is asked.
- 2: practice calls are neither counted nor refused.
- 3: texts corrected on the campaign, plan choice, price and FAQ pages.
- 4, 5: in CAL-289. 6: tests added for practice calls, outreach and the spend cap.
