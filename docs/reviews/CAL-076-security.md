# CAL-076 security review, part 1: what a free trial may cost

**Verdict: PASS WITH NOTES**

Branch `cal-076-trials-pause`, commit e1ffe82, reviewed 2026-12-28 against `origin/main`. Scope: PR 1 (money) of `docs/plans/CAL-076-trials-pause.md`.
*Run* = tried here. *Read* = by reading only. No vendor was called. "Removed" = the protection was taken out of a throwaway copy and the tests were run on it.

The limits on money hold: 25 calls, 120 seconds each, $1.50 for the rest, whatever the month. The number of leads is the one limit that can be passed (finding 1),
without passing the $1.50. Paying customers are not affected. Finding 1 is best fixed before the merge, or the plan should say that 50 is approximate.

## Findings

### 1. Medium: searches at the same moment can pass the 50 leads
`services/lead-service/src/routes/internal.ts:225` and `:279`, `shared/src/quota/index.ts` (`assertWithinQuota`) (*Read*)

The leads left are read once at the start and counted one by one after each lead is stored. Searches that overlap all see the same number left, so each may store that many. A lead whose count fails
is also kept and never counted. The money stays limited: each search takes 5 cents of the $1.50 under a lock, so at most 30 searches in a trial's life. The rule "50 leads in total" (D-028) is not kept.
*Fix:* for a trial, take the leads before they are stored, in one step that also checks the lifetime total (a row lock, as for calls), and give back what wasn't used. Add a test with two searches at once on a real database.

### 2. Low: the warning about an expensive call misses demo calls and the phone line
`services/calling-service/src/services/callResult.ts:145-167` (*Read*; *Run*: removed, all 1,214 tests of the service still pass)

The function returns for a demo before it compares the cost, but a demo is a real call and one of the 25. It may well be a trial's first. The amount compared is also only what Vapi reports: numbers bought
at Twilio and imported are billed by Twilio separately. So the price that the $10 rests on can be too high without a warning.
*Fix:* compare before the return for demos, still only for the first result. Lower `callCents` by the price of the line, or say in the comment that it isn't included. Add a test for a trial, a customer and a demo.

### 3. Low: an operator's lower cap no longer stops a trial's calls
`services/billing-service/src/spendCap.ts:107-115` (*Read*)

For a trial, `call` is answered before the daily and monthly caps are read. Until now an operator could stop all spending of an organisation by setting its cap to 0; for a trial that now stops searches, AI and
emails, but not the calls that are left. At most 25 calls, and suspending works. Test 6 of the plan ("a lower one counts") covers only the other spending.
*Fix:* refuse a trial's call if either cap is 0, or say on the admin page that a trial is stopped by suspending it.

### 4. Low: a trial without money left keeps its automatic emails waiting for ever
`services/notification-service/src/lib/email.ts:219`, `services/notification-service/src/lib/coldEmailBilling.ts:67` (*Read*)

The new scope `trial` isn't known here. It is treated like the daily cap: the step waits until midnight and asks again every day, although a trial's money never comes back. After the customer pays, emails that are weeks
old would go out. Nothing is sent or charged meanwhile.
*Fix:* treat `trial` like `monthly` (skip the step), or pause the automation with a reason. Add `trial` to the type.

### 5. Low: two limits can be loosened by an operator, although the code says they can't
`services/platform-service/src/routes/quotaCredit.ts:33`, `shared/src/quota/trial.ts:3` (*Read*)

Crediting calls lowers the counter that the trial's limit is now read from, so each credit gives a trial that many calls more than 25. Setting a trial to `ACTIVE` and back lets the month reset in between and gives a new $1.50.
Both need an operator and are written to the audit log, and no customer can do either. But an operator who credits a trial in good faith isn't told that it passes $10.
*Fix:* refuse calls as a credit for a trial, or show that it raises the cost. At least correct the comment.

### 6. Low: protections without a test
(*Run*)

- `services/campaign-service/src/routes/campaigns.ts:424`: without `action`, a trial's run start would take $1 of its $1.50. Removed: all 581 tests pass. Only the sweep's request is tested. This is test 13 of the plan.
- `services/campaign-service/src/routes/campaigns.ts:393-416`: the comparison with a trial's calls left, and its text. Removed: all 581 pass.
- `services/calling-service/src/services/callClaim.ts:126`: with the check moved before the charge, all 288 unit tests that were run pass. Only the database check
  (`tests/integration/repeat-calls.check.mjs`, which CI runs) can catch it, so it must stay there.
- `services/lead-service/src/routes/internal.ts:233`: asking Google for all 20 instead of those left passes too, because only the number stored is checked, although the test's name says "asks Google".
- `maxDurationSeconds` is tested for campaign calls only. Demo and outreach calls use the same `callRequest`, so they are right today (test 10 of the plan asks for them).

*Fix:* one assertion for each.

### 7. Low: a setting that does nothing is still in the example file
`.env.production.example:112` (*Read*)

`TRIAL_CALL_CAP=25` is left there. Someone may lower it and believe it works. *Fix:* delete the line.

## Checked, no finding

- **Every call goes through the limit** (*Read*): campaign, follow-up, postponed, outreach and demo calls all use `placeCall`, the only caller of `createCall`. It checks before the claim, asks billing with `action: "call"`, and checks again in the claim.
- **Order in the claim** (*Read*): the charge updates this month's row and so holds it; the lifetime total is read after it, in the same transaction. Claims at the same moment take turns. A refusal rolls back the charge, the claim and the lead.
  The month's row is the lock, so one call too many is possible exactly at a change of month. The plan accepts that and leaves money for it.
- **Units given back** (*Read*): only when Vapi certainly refused, once per claim, in the month they were taken from. An unknown result keeps its unit. Deleting leads or call logs gives nothing back, which is better than the old counting of `CallLog`.
- **`action`** (*Read*): only server code sets it. The gateway's two values are constants, and `/internal` needs the internal token. No tenant input reaches it. An unknown or missing value is counted. For everyone but a trial it has no effect (*Run*).
  The actions that take nothing pay for nothing themselves: searches, scores and calls behind them make their own reservation or are counted.
- **The $1.50** (*Run*): 150 cents pass and 151 don't, also with two at once and after a new month, for a running, paused or suspended trial. Removing the "no reset" rule fails 4 tests. The row is locked before it is read. Only single emails are ever released.
- **Who is a trial** (*Read*, *Run*): `ACTIVE` never is, whatever the subscription says; an overdue customer isn't; a trial at Stripe is `ACTIVE` after its checkout and isn't. Between Stripe's first event and the end of the checkout it still counts as ours, which only
  delays the higher limits. Paying gives the normal caps at once. `PAUSED_NO_CREDIT` would not count as a trial, but nothing sets it.
- **Paying customers** (*Read*, *Run*): monthly limits, caps, reservations and resets are as before, and no maximum length is sent to Vapi.
- **Gemini** (*Read*): each request goes through a reservation, and prompts and stored transcripts are cut to a few thousand characters. Only the first qualification sends the whole transcript,
  which the two minutes keep short. So 25 requests for a cent is safe.
- **Phone numbers** (*Read*): buying is switched off by a constant in the code, for everyone. Before it is switched on, a trial must be excluded.
- **Tenant isolation** (*Read*, *Run*): each new query uses the organisation from the login, from an internal caller or from the call's own lead. Another organisation's usage changes nothing.
- **Answers and logs** (*Read*): no vendor cost, secret, phone number or database text. The cost warning carries only a code. A failed check still means no call (D-016).
- **Do-not-call, consent, calling hours, webhooks, login** (*Read*): unchanged. No file from the off-limits list is touched, and there is no migration.

## Tests

*Run* here: billing `spendCap` 26, calling 288 in four files, lead `geminiLimits` 39, campaign 581, `org-blocked-shared`: all pass. Four tests of `tests/gemini-shared.test.ts` ("the io bundle") failed because `shared/dist` had no generated
Prisma client while the database check was running. That is this worktree's state, not the branch's code; run them again after a full build. The database check itself was not run here, and its last correction (25 units instead of 20) was not yet committed.

## Before sign-up opens

The $10 rests on a call minute costing at most 16 cents, with the phone line. Read the real price, from Vapi and from Twilio, and that a call really ends at 120 seconds, from the planned test call (D-024).

## Summary

A trial can no longer spend without end: calls are counted for its whole life and end after two minutes, and searches, AI and emails share $1.50 that never resets. No customer can get around the money limits, and paying customers notice nothing.
The number of leads can be passed by searches at the same moment, at no more than the $1.50. The rest is small: a warning that misses demo calls, a cap of 0 that no longer stops a trial's calls, and a few tests that are missing.
It may be merged once the database check passes and the four tests above have been run after a build.

## After the review (main session)

Not rechecked by the reviewer.
- **1:** fixed. `takeTrialLead` counts each lead under a lock before it is stored. A new case in `repeat-calls.check.mjs` runs it from two processes at once and stops at 50.
- **Found by that case, older than this change:** two first uses of a month at the same moment failed each other (`getOrCreateUsage` in shared), so a search could be refused or a lead not counted. Fixed for every customer.
- **2:** fixed. Demo calls are compared too, with 3 cents added for the phone line, and there are tests.
- **3, 4:** fixed, with tests.
- **5:** the comment in `trial.ts` now says what an operator can do. It isn't refused: giving a customer more is the operator's decision, and it is audited.
- **6:** tests added for the campaign start (both), the number of leads asked for, and demo calls.
- **7:** `.env.production.example` is Kavinda's file; they are asked to delete the line.
- **Checks:** all 55 cases against a real database pass, and so do the four tests named above.
