# CAL-307 and CAL-270 security review: spending given back for a call that wasn't made

**Verdict: PASS WITH NOTES.** Money is given back only for a call that certainly wasn't made, once, and never more than was taken. One medium finding: the spending limit was the only thing that stopped a campaign whose calls Vapi refuses one after the other, and it no longer does. Two low ones.

Branch `cal-270-trial-race`, commit ca2d298 (PR 215), reviewed 2026-12-30 against 5fe5b28. Also a recheck of CAL-310 (5fe5b28, PR 214).

Run: tests of calling (1,812), billing (941), campaign (660), lead (295), notification (2,724) and the root (1,790), all pass. Type checks of those five services and `shared`: clean. One throwaway test for finding 1, deleted. All checks of both pull requests are green; the log of PR 215 shows both new cases passing.

Not run by me: the check on a real database (CI ran it), and real calls.

## What was checked

| Question | Result |
|---|---|
| Given back for a call that was made? | No. Vapi is asked only after the claim, so a failed claim means no call. After that, only `rejected` and `unavailable` give back. A timeout, a lost connection, a 5xx, an answer without an id and a cut request are all `unknown` and keep the money. If the result can't be saved, the outcome becomes `unknown` too |
| Twice? | No. The two places can't both run for one call, and the request is sent once, also when billing doesn't answer. Then the money stays taken |
| More than was taken? | No. Both use the same constant. Billing also refuses more than 100 cents or an old date, and never goes below zero |
| Many requests at once? | Checks and returns wait for each other on the customer's row. An amount counts until it is given back, so calls in progress can't pass the limit together |
| Over midnight or the end of a month? | The date is taken before the request. If the day changes in between, the money stays taken. An amount from a day or month that was already reset isn't taken off the new one. This needs the clocks of the two services to agree; in production they run in one process |
| Trial to paid plan in between | Nothing was reserved, so `reservedAt` is null and nothing is given back |
| Paid plan to trial in between | The 50 cents were counted in the same total they are taken from |
| Billing answers in the old form, without `reserved` | Nothing is given back. Safe while the two are deployed one after the other |
| Practice calls | Reserve and give back nothing |
| Lead search, campaign start, Gemini | They ignore the new return value. Allowed and refused are decided as before |
| Tenant isolation | The organisation is the one the call was checked and claimed for. The release route is internal only |
| Logs | Organisation id and status only |

## Findings

### 1. Medium: nothing stops a campaign whose calls are all refused, and it can hold up other customers

`services/campaign-service/src/workers/campaignWorker.ts:334` and `:415`, `services/calling-service/src/services/vapiClient.ts:296`

When Vapi refuses a call for good (400, 404 or 422), the lead becomes FAILED and counts as handled, so the limit of 20 empty rounds starts again. The call's unit was already given back. Now the 50 cents are too, so neither the plan nor the spending limit ever ends the run. With the default limit it used to pause after at most 200 such calls a day. Trials never had this brake.

These refusals also count for the breaker that all customers' calls share. I confirmed it: after five in a row, the next valid call isn't sent.

*Scenario:* a customer's number no longer exists at Vapi. Each of their 2,000 leads is refused and marked FAILED, although nothing is wrong with the leads. The breaker opens, and each later attempt that is refused opens it for another 30 seconds. Other customers' calls wait meanwhile, and a campaign of theirs that gets nowhere for 20 rounds is stopped.

*Fix:* don't count `rejected` as a failure of Vapi in the breaker, as is already done for "too many calls". Pause a campaign after a few refusals in a row (say five), with a reason the customer can read. The shared breaker is older than this change, so this can be its own item, but it should be done before go-live.

The other loops are fine. "Unavailable" still stops after 20 empty rounds. "Too many calls" waits up to five minutes between requests. An outreach call that is refused for good stops that person, and other failures are tried again later.

### 2. Low: comments that are no longer true, and a setting that turns the return off

`services/calling-service/src/services/vapiClient.ts:100`, `services/notification-service/src/workers/outreachOrchestratorWorker.ts:142`, `shared/src/quota/gemini.ts:12`, `services/calling-service/src/services/vapi.ts:258`

The first says the reservation can't be given back yet, and gives that as the reason for the waiting time after "too many calls". The second and third say much the same.

*Scenario:* someone removes the waiting time because its stated reason is gone. It is still needed, to spare Vapi.

Also, if `SPEND_CAP_CALL_TRIGGER_CENTS` is set above 100, billing refuses every return. That errs on the safe side and is logged.

*Fix:* correct the comments, and mention the 100 cents next to the setting.

### 3. Low: the new check runs the whole daily job on the whole local database

`tests/integration/stripe-events.check.mjs:308` and `:342`

`trialExpiryWorker` isn't limited to the check's own organisations. In CI the database is empty. On a developer's machine it also pauses other expired trials, deletes old invitations, and tries to send reminders if `NOTIFICATION_SERVICE_URL` is set. An expired trial that was there before also makes `job.pastDued` (line 353) wrong. The guard limits all of this to the local machine.

*Fix:* set `NOTIFICATION_SERVICE_URL` to the check's own small server, and say at the top of the file that it needs an empty database. Or compare only the audit rows, which are already counted per organisation.

## Do the tests prove what they say?

- **CAL-270:** yes. The organisation's row is locked, the first side takes the subscription and waits, and only when two connections wait is the lock released. So both really overlap, in both orders. The checks cover the final state, the answer to Stripe, and whether the pause was saved.
- **Can it hang CI?** No. Each wait ends after 10 seconds, the held lock after 30, the process after 90, and the CI step after two minutes. In CI the whole check took about three seconds.
- **CAL-307:** the tests cover given back once, not given back when unknown, and nothing for a trial. Not covered: a claim refused for another reason (already handled, duplicate, plan limit), and a refusal that can't be saved, which must keep the money. Both are right by reading; one case each would keep them so.

## Recheck of CAL-310 (5fe5b28, PR 214)

1. Any moment as the start of a week: **fixed.** It is rounded to Monday 00:00 UTC, and a future week is refused. Tested.
2. The team's digest paid for twice: **fixed.** The job skips one that was already emailed. Tested.
3. The Prisma client twice in the images: **filed** as CAL-311. Fine, it is only size.

The two missing tests (an admin gets the team's digest, a member their own) are there.

## Summary for the human

When a phone call certainly wasn't made, the customer now gets its 50 cents of spending limit back. I found no way to get money back for a call that was made, to get it back twice, or to pass the limit with many calls at once or around midnight. If it is unclear whether a call was made, the money stays counted. One thing should be done before go-live: if the phone provider refuses every call of a campaign, nothing stops that campaign any more, all its leads are marked as failed, and other customers' calls can be held up. The new test for a trial that is paused while its payment is saved is sound and can't block the build. The earlier fixes to the coaching digest are good.

## After the review (main session)

- **1:** fixed. Five calls in a row that Vapi refuses for good pause the campaign, with a reason for the customer; a follow-up run ends the same way. Such a refusal no longer counts in the breaker that all customers share. Tested.
- **2:** the comments are corrected, and the limit of 100 cents is described.
- **3:** the check's header now says to use a throwaway database.
- **Missing tests:** a refusal that can't be saved is tested. A claim refused for another reason goes through the same lines as the busy database.

## Recheck (f5b853f, 2026-12-30)

**Still PASS WITH NOTES.** All three findings are fixed for campaigns and follow-up runs. Outreach calls still have the gap, and there it now does more damage than before. Fix that before go-live (item 4).

Run: calling (1,814), campaign (663), notification (2,724) and root (1,790) tests, all pass; type checks of calling, campaign and notification clean; all checks of PR 215 green.

**The breaker is right.**

- Only 400, 404 and 422 were taken out. Timeouts, 5xx, lost connections and 401, 402 and 403 still count.
- A refused call now counts as a success for the breaker: it sets the count back to zero, and closes a half-open breaker. That is correct, because Vapi answered.
- A refusal leaves the waiting time after "too many calls" as it was. The money is given back as before.
- Such refusals are now "ok" in the measurement of how long Vapi takes, as "too many calls" already was. The log still has them.

**The campaign ends.** Each refused lead becomes FAILED and isn't called again, so a run can't go round for ever. A paused campaign isn't started again by the timer. Skipped people and unclear results neither count nor reset the count, so they don't cause a pause.

### 4. Medium: outreach calls have the same gap

`services/notification-service/src/workers/outreachOrchestratorWorker.ts:136`

A refused call stops that person, and nothing counts refusals in a row. My first review called this fine; that was wrong. Until now the shared breaker slowed it down: after five refusals the others got "try later" and stayed in the sequence. Now each of them is asked for and refused, up to 250 people a minute.

*Scenario:* a customer's number no longer exists at Vapi, or Vapi answers 400 because of a problem with our own account. Everyone who is due for a call is stopped within minutes. Launching the sequence again only takes people who are still pending, so the stopped ones don't come back.

*Fix:* after five `call_rejected` in a row in one sequence, pause it with a reason, as for campaigns. The count has to be per sequence, because one round mixes customers. Better still, stop the people only once a call in that sequence has worked.

### 5. Low: the count starts again when a run is put back

`services/campaign-service/src/workers/campaignWorker.ts:367`

`refused` isn't kept in the job, unlike `emptyRounds`. A run that is put back after one to four refusals, for example because Vapi is busy, starts again at zero.

*Scenario:* while Vapi is often busy, a campaign whose calls are all refused can lose more than five leads before it pauses.

*Fix:* keep the count in the job's data.

### 6. Low: the customer's text leaves out that the refused leads aren't called again

`services/campaign-service/src/lib/stopReason.ts:16`, `frontend/src/lib/follow-up-message.ts:14`

What it says is true. But Start doesn't take FAILED leads, so the five that were refused are not called, even after the customer has corrected the settings. The text for a follow-up run says that calling isn't available right now and to try again later. After five refusals, waiting doesn't help.

*Fix:* add "The refused leads won't be called again" to the first, or let Start take them again. Give the follow-up run its own reason.

**For the human:** the fix works for call campaigns: they pause after five refused calls and no longer hold up other customers. The same protection is missing for outreach sequences, where everyone due for a call could be dropped within minutes. No money or do-not-call protection is affected.

## After the recheck (main session)

- **4:** fixed. Five calls in a row that are refused for good pause an outreach sequence too, counted per sequence and over several rounds. The other people stay in it. The count starts again after a restart.
- **5:** fixed: the count is saved with the job when a round is put back. A shutdown doesn't save it.
- **6:** fixed: the texts say that the refused people aren't called again, and a follow-up run has a text of its own.

Tested. Not rechecked by the reviewer yet.

## Second recheck (cecc1c4, 2026-12-30)

**PASS WITH NOTES. Findings 4, 5 and 6 are fixed.** Nothing left has to be done before the merge.

Run: campaign (664) and notification (2,729) tests pass, type checks of both clean, all checks of PR 215 green.

- **Can a sequence pause wrongly?** No. Only an answer from Vapi that refuses the call for good counts; a do-not-call block doesn't. A call that was made sets the count to zero. The count can last for days if no call is made in between, but five refusals with no success is what it should catch. Resume starts at zero.
- **Can it never pause?** Only if the process restarts again and again before the fifth refusal. With more than one process each would count for itself, so a few more people would be stopped first. Both are acceptable.
- **After the pause:** the others in the same round are left alone, because the sequence is read again before each person.
- **Memory:** one small number for each sequence that has one to four refusals. It isn't removed when such a sequence ends, but it is gone at the next restart. No limit is needed.
- **Campaign:** the count is saved each time a round is put back, except by a shutdown, as the comment says. A new Start begins at zero.
- **Texts:** all three are true. The one for a follow-up run, unlike the other two, doesn't say that the refused leads won't be called again. Optional: add it.

The follow-up run's text now says it too (main session, after the second recheck).
