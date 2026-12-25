# CAL-171 — security review

Commit `cb7efec` on `cal-171-retry-settings`, reviewed alone; CAL-081, CAL-164 and CAL-165 below it have their own reviews. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

A lead that didn't answer gets the first call plus at most `maxRetryAttempts` automatic retries, none before the delay has passed. Nothing new calls by itself. Nothing here must be fixed before the merge; finding 1 is worth a test in this PR.
No migration, dependency or off-limits file is touched.

## What I ran, and what I only read
Fake database, fake Vapi, fake keys. Code was changed only in a temporary copy, since deleted.

| Check | Result |
|---|---|
| Tests: campaign-service 242, calling-service 487 | all pass |
| Typecheck: campaign-service | clean |
| The real claim, call route and `callCompletedWorker` together, 15 cases | question 1, findings 2, 3 and 4 |
| 24 changes, each removing or weakening one condition | 18 noticed, 6 not (question 4) |

**Only read:** the sweep, the campaign worker, the follow-up run, "schedule follow-up" in lead-service, the settings page and form. The mutations also covered the first three.
**Not run:** a real Postgres or Redis, `tests/integration/repeat-calls.check.mjs`, the frontend, `npm run test:all`.

## Findings

**1. Low: no test notices if the settings route stores the request as sent.** `services/campaign-service/src/routes/campaigns.ts:93`
The code is right: only the three checked numbers are stored. With `data: req.body` instead of `data: settings`, all 242 tests still pass.
*Scenario:* a later edit does that. A customer could then send `organizationId`, `status` or `jobId` and move the campaign to another organisation or change its run.
Fix: one test that sends `{ maxRetryAttempts: 1, organizationId: "b", status: "RUNNING" }` and expects only the first to be stored.

**2. Low: a lower maximum doesn't stop retries that are already scheduled.** `services/campaign-service/src/workers/callCompletedWorker.ts:151-157`
The settings are read once, when the call ends. *Run:* a lead was armed with a maximum of 3, the maximum was then set to 0, and the due retry was still called. It was not armed again afterwards. A longer delay doesn't move a scheduled retry either.
The settings page does say "Changes apply to future follow-ups only", and someone still has to start the call. But the form also says "Set to 0 to disable retries entirely".
Fix: correct that sentence, or leave out leads over the maximum when a run is made. The second needs a way to tell automatic retries from those scheduled by hand.

**3. Low: two leads with one number can now both be retried, if someone scheduled the second by hand.** `services/calling-service/src/services/callClaim.ts:143-157`, caused by the time now set at `callCompletedWorker.ts:156`
For a retry, the check for a duplicate number only counts calls made after the retry was due. Before this commit an automatic retry had no due time, so every earlier call counted.
*Run:* A isn't answered; B, with the same number, is skipped as a duplicate; the user schedules B by hand and it isn't answered either. A's retry is then called, where without a due time it was refused as a duplicate. In one run B is still skipped after A. In separate runs both can be called, so the person can get up to twice the maximum, with less than the delay between calls.
Without the scheduling by hand, B stays skipped.
Fix: for a retry, compare with the time of the lead's own last call instead of the due time.

**4. Low: values stored earlier outside the ranges stay in force, and block saving.** `campaigns.ts:66-83`, `frontend/src/components/followup-settings-form.tsx:41-45`
The old route stored any whole number, and the form's `min` and `max` don't stop typing. See question 3 for each value. The form always sends all three settings, so one old value out of range makes every save fail, even of another field. As far as I know, Next.js hides the text of a Server Action's error in production, so the customer wouldn't see which field is wrong (not run).
Fix: check the ranges in the form, next to the field. Before go-live, look once for campaigns with values out of range.

## Answers

**1. More often or sooner than the settings allow?** Not automatically. *Run:* with a maximum of 0, 1, 3 and 10 there were 1, 2, 4 and 11 calls, and each try before the due time got 409.

| Path | Result |
|---|---|
| Start, campaign worker, follow-up run | Each takes only retries that are due |
| Claim | Checks the time and the attempt number again. It doesn't check the maximum |
| Sweep | Takes only `PENDING_CALL_WINDOW`. A due retry that Start postponed was already past its delay |
| Replayed job | Changes nothing if the lead was called again, is armed, or its next call was released or refused (last two run) |
| Lead scheduled by hand | Called at the chosen time, even over the maximum: the user's decision. It isn't armed again after that (run) |
| Settings changed in between | Finding 2 |
| Two leads with one number | Finding 3 |

- The delay counts from when the job runs, so a late job makes the retry later, never sooner.
- `callAttempts` counts every call to the lead, including answered ones and those with an unknown result. A callback after three earlier calls therefore gets no retry with a maximum of 3 (run). That is on the safe side, but stricter than the form's text.
- Leads armed before this commit have no time, so Start calls them at once, one last time beyond the maximum if they are over it.

**2. Does anything new call by itself?** No. The commit adds no job, timer or call. A retry still needs Start or "Run follow-ups". As before, a due retry that Start finds outside calling hours is postponed, and the sweep then calls it. New is that "Run follow-ups" includes automatic retries, because they now have a time.

**3. The settings route**
- **Validation:** only whole numbers in the form's ranges. Text, `null`, fractions and objects get 400, and nothing is stored if one value is wrong.
- **Tenant isolation:** the campaign is looked up with the organisation from the login; another organisation's gives 404. The update after that uses the ID alone, which is safe because a campaign never changes organisation, but adding `organizationId` would match rule 1.
- **Values stored earlier (run in the worker):**

| Stored | Effect |
|---|---|
| Delay 0 or negative | Due at once, as before this commit |
| Maximum 1000 | In practice no limit, but each retry is still started by hand |
| Maximum negative | No retries |
| Delay 2147483647 | A date in the year 247010. Not tried on Postgres; if it refuses the date, `.catch(() => {})` hides that and the lead stays `CALLED` |

**4. Do the tests notice?** The important ones, yes: the maximum and its exact count, the delay and its unit, the latest-attempt check, a lead scheduled by hand, every range check but one, the organisation in the route, and the due time in Start, worker, follow-up run, sweep and claim. Not noticed:

| Change | Why it matters |
|---|---|
| Route stores the request as sent | Finding 1 |
| Organisation left out of the lead update, or of the attempt lookup (2 changes) | Little: both also use the lead's own ID |
| `callAttempts` left out of the lead update | A new call between reading and writing could be armed for the wrong attempt |
| Follow-up delay of 0 accepted | None today; the setting isn't used |
| Claim's first comparison of the attempt number | None: the update after it compares again |

The time limit in `campaign-worker-fire-and-forget.test.ts:210` (100 ms) failed in several runs while other tests ran beside it, and passed otherwise. It can fail in CI without a cause.

## Before go-live
The retries don't happen in production yet. The call result doesn't reach the worker until CAL-088 (Vapi's webhook gets 401) and CAL-037 (BullMQ refuses the job ID `callCompleted:<id>`) are done; until then a lead that didn't answer stays `CALLED`. I read both in the backlog, and the ID check in BullMQ 5.76.4. Test one no-answer from webhook to retry when they are.

## Summary for the human
The retry settings now work as the form describes: the first call plus at most the chosen number of retries, never before the delay, and always started by a person. The commit can be merged. Add the small test from finding 1; the other findings are rare cases or old values and can follow. Customers will only notice the change once CAL-088 and CAL-037 are done.

## After the review (main session, 2026-12-25)
- **1: test added.** **4: fixed:** the form sends only what changed. **2:** the form now says that 0 stops new retries.
- **3:** noted on CAL-037, which makes it possible.
