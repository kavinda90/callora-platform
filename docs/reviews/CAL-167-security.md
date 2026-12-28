# CAL-167 security review: why a campaign paused or stopped

**Verdict: PASS WITH NOTES**

Branch `cal-167-why-stopped`, commit 8f3ed50, reviewed 2026-12-27 against `origin/main`. No security or compliance problem:
campaigns pause, stop, retry and call as before. **Fix finding 1 before the merge:** it gives customers the wrong reason in the most common case.
*Run* = tried in a throwaway copy. *Read* = by reading only. Paths are in `services/campaign-service/src/` unless named.

## Findings

### 1. Medium: used-up monthly calls are shown as "your plan couldn't be checked"
`workers/campaignWorker.ts:380-387`

The worker compares the error's name with `QuotaExceededError`, but the check it calls, `assertWithinQuota`, throws one named `QuotaError`
(`shared/src/quota/index.ts:84-137`). So a customer whose calls for the month are used up reads "Press Start to continue". That
pauses again at once, and the advice to upgrade never appears. The right text appears only when calling-service refuses the call.

*Run* with the real error class: the campaign pauses as before, no call is made, and the recorded reason is `WORK_PAUSED_CHECK_FAILED`.
*Fix:* compare with `QuotaError` and its `status`: 429 is the used-up plan. The same class with 402 and not blocked means that there is no
subscription; that needs its own text, or the one about billing. Add a test with the real class.

### 2. Low: an older reason can be shown for a newer stop
`lib/stopReason.ts:25-66`

The newest saved row counts. If a row can't be written, or the process ends between the change of status and the row, the page shows the
reason of an earlier pause of the same campaign, if there was one. In email and outreach the customer's own start ends an old reason
(`OWN` in notification-service `lib/pauseReason.ts`); starting a call campaign leaves no such row. *Read.*
*Fix:* write a row when a run starts and include it in the look-up, or keep the reason on the campaign in the same write as the status (a
migration).

### 3. Low: gaps in the tests
Of 14 deliberate mistakes 4 left campaign-service's tests green (*Run*): the wrong name in finding 1; the campaign's id missing in the look-up, so that
another campaign of the same customer gives the reason; `stopReason` missing from the page's answer; and `no_available_number` not
recognised.
*Fix:* one test of `GET /campaigns/:id` with two paused campaigns of one customer, and one more line in the 20-rounds test.

### 4. Info: "no phone number" can hide another cause
`workers/campaignWorker.ts:419-436`. One lead without a number in the last round decides the reason, also if the others failed for
something else. *Read.* The number is the more useful hint, so I would leave it.

## The questions

- **Pause, stop, retry and calls:** unchanged. `trial_cap` and `spend_cap` were `quota` before and still pause; `no_number` was
  `leftover` and still counts as not handled, so it is tried again and stops after 20 rounds. A follow-up run stops for the first two
  with the same answer to the page as before, and counts `no_number` as not called. *Read*, and tests fail when either is changed (*Run*).
- **Failed audit write or read:** neither changes anything. The write comes after the status and only if that really changed; an error is
  reported and swallowed. A failed read gives no reason, and the page shows its old text. *Run.*
- **Tenant isolation:** the reason is looked up with the id and organisation of a campaign that was already found for the session's
  organisation. The outreach count names the organisation too. *Read*; the tests cover both.
- **What the reasons reveal:** fixed sentences only. A missing Vapi key reads as "calling isn't available at the moment". The short action names
  also appear in the customer's own audit log; they name no vendor, key or limit.
- **Customers being deleted:** no new problem. A deletion sets running campaigns to `CANCELLED`, which none of these writes replaces.
  A row written just before holds only ids, no personal data. A pause for a blocked customer already wrote one. *Read.*
- No migration. The look-up has an index (`entity`, `entityId`).

## Tests run

campaign-service 557 and notification-service 2698 passed, both typechecks clean. Root and frontend tests were not run; I read the two pages.

## Summary for Kavinda

Customers now see why a call campaign paused or stopped. Nothing changes in when campaigns run or call. One text is wrong
and should be fixed first: when the calls of the month are used up, the page says "press Start" instead of "upgrade".

## After the review (main session)

Not rechecked by the reviewer.

- 1: fixed. The reason comes from the real error's fields, no subscription has its own text, and the test uses the real class.
- 2: fixed. Each start writes a row, which makes older reasons out of date.
- 3: tests added for all four.
- 4: stays as it is.
