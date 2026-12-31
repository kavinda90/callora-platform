# CAL-167 security review: the reason when a few leads keep a campaign from finishing

**Verdict: PASS WITH NOTES.** Only the recorded reason changes. When a run stops and who is called stay the same, and nothing in the text can lead to a call that shouldn't be made. But the text can be untrue in ordinary cases, and its advice can't be followed. I would change the wording before merging.

Branch `cal-167-stuck-lead`, commit `0707eac` (PR 224, draft), reviewed 2026-12-30 against `cal-313-packages`.

Run: campaign (667 pass) and its type check. The findings come from reading the code.
Not run: other suites. All CI jobs were still pending.

## What was checked

| Question | Result |
|---|---|
| When a run stops | Unchanged. The new value is only passed on as the reason; `retryRound` still counts 20 rounds in a row that handled nothing. |
| Which leads are called | Unchanged |
| Can the advice lead to a wrong call? | No. Start picks only leads that are waiting and due, and calling-service checks the do-not-call lists, consent, calling hours and the attempt again for each call. Asking again after a lost answer can't call twice. |
| A run with one lead | It gets the old text, as 1 isn't less than 1. |
| Other lists of the reasons | None is missing it. The types and the lookup are built from `REASONS`, the lookup works by the start `WORK_STOPPED_`, and the campaign page shows the text it gets. The audit log page shows the raw name of every action, this one too. |
| Customer separation, secrets, off-limits files | Not touched. The text names no lead and no number. |

## Findings

### 1. Low: a real outage in the middle of a run now blames the leads

`services/campaign-service/src/workers/campaignWorker.ts:447`

The condition counts every lead that isn't left over, also those called in earlier rounds. If 50 of 100 leads are called and calling-service then answers every request with an error, 50 are left, which is less than 100. After 20 rounds the customer reads that the leads are the reason. Errors that end here are, for example, a 500, or a 503 because the do-not-call lists couldn't be read (`compliance_check_failed`). Some outages are still named correctly: no connection, or Vapi not available.

*Scenario:* the database of the do-not-call lists is slow for ten minutes. The customer looks for mistakes in 50 good leads, instead of just pressing Start.

*Fix:* a text that is true in both cases, see finding 3.

### 2. Low: "The others are done" isn't always true

`services/campaign-service/src/lib/stopReason.ts:19`

The others can also be postponed until calling hours or a better time. That counts as handled in the run. For a stopped campaign the sweep doesn't call them later (`services/campaign-service/src/workers/sweep.ts:129` takes only COMPLETED ones); they wait until someone presses Start when they are due. The campaign page then says, just above, that postponed calls "start by themselves during calling hours". That line was already wrong for stopped campaigns, but now two texts tell the customer that there is nothing to do.

*Scenario:* one lead fails and 40 are postponed to the next morning. The customer reads that the others are done, and 40 people are never called.

*Fix:* leave the sentence out, and show the line about postponed calls differently for a stopped campaign.

### 3. Low: the advice can't be followed, and is gone when it is needed

`services/campaign-service/src/lib/stopReason.ts:19`

"Check those leads' details or remove them": the app has no way to change or remove a lead, and the text doesn't say which leads are meant. "If it happens again" doesn't work either. The next Start makes a run of only the leads that are left, unless others are due or new. If they all fail again, none is done, the condition is false, and the customer gets the old text, that calls couldn't be made for a while.

*Fix:* for example "Callora stopped this because some leads couldn't be called, even after several tries. Press Start to try again. If it happens again, contact us." This is true for findings 1 and 2 as well. Being able to take a lead out of a campaign would be a feature of its own.

## Do the tests prove what they say?

The new test shows that one failing lead among three gives the new reason and that the lead stays as it was. It doesn't cover an outage after some calls, postponed leads, or a second Start, which are the cases above.

## Summary for the human

A campaign that stops because of a few leads now says so. This changes no calls and is safe. The sentence says a little too much, though: it can blame the leads when Callora itself had a problem, it calls postponed leads done, and it tells the customer to correct or remove leads, which the app can't do. A shorter sentence that ends with "contact us" solves all three.

## After the review (main session)

- **1, 2, 3:** fixed with the suggested wording. It no longer says that the others are done, or what to check.
- The line "They start by themselves" needs no change: the campaign page shows it only for completed campaigns (`postponedCount`).

Not rechecked by the reviewer.
