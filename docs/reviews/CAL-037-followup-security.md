# CAL-037 PR 5 — security review: call follow-up once, retries per number

Commit `db11a32` on `cal-037-job-ids`, reviewed alone; everything below it has its own review. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

A finished call is summarised at most once, and its email is sent at most once. Nothing new calls by itself, and opt-outs hold.
Finding 1 doesn't block this merge, but must be fixed before CAL-088: the case that CAL-171 finding 3 describes still happens.
No migration, dependency or off-limits file is touched.

"The worker" is `services/campaign-service/src/workers/callCompletedWorker.ts`.

## Findings

### Medium

**1. The person can still be called above the maximum, sooner than the delay, and just after they answered.** Worker `:160-229`; `services/calling-service/src/services/callClaim.ts:143-159`. Older (CAL-171 finding 3), only partly closed here.
The count is made when a lead is put back for a retry, not when the retry is dialled. A lead that already waits is not looked at again when the number is called through another lead.
*Run on Postgres, with the real worker and call claim:* leads A and B of one campaign have the same number. A isn't answered and waits for its retry. Someone schedules B by hand and B is called. A becomes due a moment later and is called too.
- With a maximum of 1 retry, that gave 3 calls.
- It also happened when B's call was **answered**: A's retry went out less than a second later, with a delay of 24 hours set.

It needs two leads with one number, one scheduled by hand, and someone pressing Start or "Run follow-ups". The test "twins with a maximum of 1" (`followUpRepeat.test.ts`) stops before A's retry, so it doesn't show this.
*Fix:* in the claim, for a `PENDING_RETRY` lead, look for calls to the number since `nextCallAt` minus the campaign's `retryDelayHours`, not since `nextCallAt`. A is then skipped as a duplicate. Test both cases above. This is in calling-service, so it can be its own item.

### Low

**2. Checks without a test, two of them between customers.** Worker `:258-260`, `:272`, `:129`, `:182-185`, `:203-221`. The admin lookup and the milestone are older; the rest is new.
Each change below was made in a copy, and all 339 tests of campaign-service still passed:
- the admin is looked up without `organizationId`: a lead's name and phone number could be mailed to another customer's admin;
- the "first qualified lead" milestone is written without the organisation's id: every customer's onboarding would show it as reached;
- the admin is looked up without the role `ADMIN`;
- the 60-second limit on the request is removed: a request that hangs would hold one of the two worker slots;
- `organizationId` is removed from the campaign read, the waiting check or the re-arm. The lead's own id still protects those today.

The code is right in each case. *Fix:* one test with a second organisation whose admin is seeded first and whose milestone must stay empty, and one that checks a signal is passed.

**3. A summary can be lost while the job reports success.** Worker `:116`, `:118-122`, `:150-156`. New. Accepted by the plan for a crash, but hard to notice.
- *Run:* lead-service answers 503 and giving the claim back fails too (a short database fault). The error is logged and the job fails. Its next attempt finds the claim taken and ends with `ok: true`. One request, no summary, although no Gemini request was made.
- *Read:* if the process dies between the claim and the answer, the sweep marks the row `UNKNOWN` and logs nothing. No page shows it, because the campaign page reads only `CALL` rows.
- *Read:* if marking the claim accepted fails, the answer is not read. The lead has its notes, but the call has no summary and no email goes out.

*Fix:* log one line with the call log's id when the claim is taken but not `ACCEPTED`. Read the answer before marking the claim, and let a failed mark only be reported.

**4. The admin's email address is stored for every summarised call, though nothing is sent.** Worker `:261`, `:91`. New.
The row says channel `EMAIL`, state `ACCEPTED`, and the admin's address. Today's score rule means that no email is ever sent (plan, section 0). The customer's data export (`services/crm-service/src/services/orgExport.ts:69`) therefore lists emails to the admin that never went out, and an old address stays after it is changed.
*Fix:* store `destination: ""`. Nothing reads it for this claim.

**5. A retry can be lost when the campaign row is locked for more than about 5 seconds.** Worker `:169`, `:320`. New.
*Run:* with the row held for 7 seconds, the transaction timed out (`P2028`, logged), the job ended with `ok: true` and the lead stayed `CALLED`. This only leads to fewer calls. No code found holds that row so long, except deletion of a very large organisation. No change needed.

### Note for the plan

**Jobs do not have one attempt until PR 9.** `services/calling-service/src/lib/queue.ts:23-28` already gives every job from calling-service 3 attempts, starting at 30 seconds. The one-attempt default belongs to campaign-service's own queue object, which doesn't add this job. Today it makes no difference, because the job id is refused. Once the id is fixed, a 503 is tried again after 30 and 60 seconds even if PR 9 sets nothing. That is safe: only requests that were not made are repeated.

## What was attacked

| Question | Result |
|---|---|
| Same job repeated, late or 8 at once | Run: 1 request, 1 email |
| 500 or a dropped connection, 5 jobs at once, then again after the sweep | Run: 1 request, 0 emails, claim `UNKNOWN`, no units |
| Two leads with one number reported at once, 30 pairs | Run: exactly one waits each time |
| Late job of an earlier attempt | Read, and the test notices: refused by the step key |
| Opt-out before the job | Run: not put back. After it: read, the dial check looks at every lead with that number and the do-not-call lists |
| Soft-deleted lead | Run: a no-answer marks it `PENDING_RETRY`, but the claim refuses to call it. A summary is asked for, but lead-service answers 404 (read), and no email goes out |
| Campaign cancelled in between | Run: the lead waits. Read: the sweep starts only postponed leads of `COMPLETED` campaigns, so a person must press Start or "Run follow-ups" |
| Maximum or delay changed in between | Read: taken under the lock, as it is then. Lowering it later doesn't take back a lead that already waits |
| Lead moved to another campaign | Run: waits under the new campaign's settings. Its own attempts still count. No route moves leads today |
| Unknown calls | Read, and the test notices: counted. Without a webhook the lead stays `CALL_UNKNOWN` |
| Outreach calls | Read: never put back, the step key differs |
| Allowance, trial cap | Read: no units; the trial cap counts `CALL` only |
| Duplicate numbers, campaign page | Read: no `campaignId`; the page reads `CALL` only |
| Expiry sweep | Run: `UNKNOWN`, lead and usage untouched |
| Data deletion | Read: removed with the organisation, and by the second pass if written late |
| `repeat-calls.check.mjs` | Read: it counts all of an organisation's attempts, but never queues `callCompleted`, so no such row appears. Not run |
| Locks | Run: 200 rounds of jobs, claims, settling, cancels, lead edits and sweeps side by side (600 real calls): no deadlock in Postgres' log. Order is campaign, then lead, as in the call claim. No request is made inside a transaction |
| Tenant scoping | Read: the job names no organisation. The call must belong to the lead, and every later query uses the lead's own organisation. The first lead lookup is by id alone, from our own queue (older, needed to learn the organisation) |
| Logs, errors, job data | Run and read: ids and status codes only. The job holds three ids; the claim's error text is replaced before BullMQ stores it |
| Production today | Read: the job id is refused, so nothing runs. `core` has no `LEAD_SERVICE_URL`: the worker logs one line and makes no claim, so those calls can still be summarised later |

## What I ran

- All 339 campaign-service tests and its typecheck: both pass.
- 44 changes to the worker, one at a time, in a copy. 28 were noticed. Of the 16 others, finding 2 names those that matter; the rest are covered by another condition, or concern the score limit that no real score reaches.
- 14 cases on Postgres 17 (port 54394) and a throwaway Redis (port 54395), with the real worker, shared claims and call claim. lead-service and notification-service were fakes, so the 503 and 404 meanings were read in `lead-service/src/routes/internal.ts`, not run.
- Everything started was stopped and deleted. No `.env` file was read and no code changed.

## Summary for the human

This part does what it promises for summaries: however often Vapi reports a call, we pay for at most one summary and send at most one email. People who opted out are not called. One older gap remains: if the same number is in a campaign twice and someone schedules the second lead by hand, the first lead's automatic retry still goes out. The person can then be called more often than the setting allows, even just after a conversation. It can't happen today, because Vapi's results don't arrive yet. Merge this, and fix finding 1 before CAL-088.

## After the review (main session, 2026-12-26)
- **1: fixed in the claim** (calling-service): a due retry is skipped as a duplicate when another lead with the number was called since the retry was ordered.
- **2: tests added** for the admin, the milestone, the time limit and the organisation filters. **3 and 4: fixed.** **5:** no change.
