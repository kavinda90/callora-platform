# CAL-081 — security review

Branch `cal-081-repeat-on-restart` (67ca9b6) vs `origin/main` (merge base fdccdd2). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-081-repeat-on-restart.md`. Decisions: D-010, D-011, D-012.

**Verdict:** PASS WITH NOTES

The claim works: with real processes, no kill, stop, rerun or second click gave a second call for the same attempt. One gap remains: two leads with the same number can both be called if one of them is scheduled for later (finding 1, Medium). From reading the code, `main` calls both in every case, so the branch is still an improvement and this doesn't block. I recommend fixing it before the merge, because the plan promises one call (criterion 3).
The migration is safe to run. Because of it, Kavinda merges this one (D-010). No other off-limits file is changed, and there is no new dependency.

## Verified by running
All in a copy outside the worktree, on my own Postgres 17 and Redis, with fake keys and the harness's fake Vapi.

| Check | Result |
|---|---|
| Restart harness on the built `core` and `io` | Passes: 31 of 32 cases, plus the known failure (`call-result`) |
| `npm run test:all` | No test failed |
| 20 leads with one number, claimed at once | 1 call. Without the campaign lock: 20 calls |
| 480 requests, 24 at a time, on 40 leads, with random re-arms, vendor errors and claims made to expire | 0 deadlocks, 0 claims left open, usage = units = accepted plus unknown (94) |
| Trial cap of 20, 40 requests at once | 40 calls from 0 used; 37 more from 19 used: finding 3 |
| Migration on 500,000 leads and 1,000 organisations, also beside an open write | Applied; 25 ms in one transaction |
| Prisma client from `main` reading a row with the new value | Fails: finding 5 |
| 48 changes that break the code | 38 caught by unit tests, 10 not: finding 6 |
| Merge with `origin/main` (71c60cc) | No conflict (`git merge-tree`) |

## Findings
**1. Medium (run): two leads with one number are both called if one is scheduled for later.** `services/calling-service/src/services/callClaim.ts:133-146`
The duplicate check only counts calls made after the lead's due time. If that time is still in the future, no call can count, so the check always passes. Start takes `PENDING_RETRY` leads whatever their date (`services/campaign-service/src/routes/campaigns.ts:350`).
*Scenario:* leads A and B have the same number. The customer schedules a retry for B tomorrow, then presses Start today. The person is called twice, seconds apart. No crash or race is needed.
*Fix:* see finding 2. The unit test "contacted before it became due" (`callClaim.test.ts`) expects the 200 with a due time in the future, so it has to change: put both times in the past.

**2. Medium (run): a lead scheduled for a later day is called now if a run already holds it.** `callClaim.ts:25-28`, `services/campaign-service/src/lib/campaignRun.ts:18-21`, `workers/campaignWorker.ts:411-413`
Scheduling doesn't change `callAttempts`, so the run's number still fits, and the due date is only checked for jobs from before CAL-081.
*Scenario:* a campaign is running. The customer schedules a lead that hasn't been called yet for next Tuesday, because the person asked for that. Minutes later the run calls it, and on Tuesday nobody does. `main` does the same (*read*).
*Fix for 1 and 2:* in `isWaiting`, a `PENDING_RETRY` lead with `nextCallAt` in the future, or a `PENDING_FOLLOWUP` lead with `followUpAt` in the future, is not waiting. I tried this in calling-service: both scenarios then behave, the lead stays scheduled, and 28 harness cases pass. Only the unit test named above fails. Start should then also leave out retries that aren't due, and the page's count with it; today it includes them, so this is a small product change.

**3. Low (run): the trial cap can be passed by as many calls as run at once.** `services/calling-service/src/services/vapi.ts:207-224`
It is read before the claim and not again inside it. See question 2. Same on `main`, where unknown calls weren't counted either.
*Fix:* count again inside the claim, after `chargeInTx`. That update locks the organisation's usage row, so claims take turns. Tried: exactly 20 calls from 0 used, exactly 1 more from 19 used.

**4. Low (run): cancel doesn't stop a follow-up run.** `services/campaign-service/src/routes/campaigns.ts:460`, `callClaim.ts:117`
A follow-up run sends no `runId`, so its claims don't look at the campaign's status. After a cancel, the two remaining leads were still called. The comment says "nothing dials after the answer". Same on `main` (*read*).
*Fix:* stop the loop, and refuse a claim without a `runId`, when the campaign is `CANCELLED`. Follow-ups on a campaign cancelled earlier would then need a decision.

**5. Low (run): after a rollback, outreach lists can fail.** `migration.sql:14`
Once a recipient is `UNKNOWN`, the old code can't read that row: "Value 'UNKNOWN' not found in enum". A list that includes it fails; the old tick, which asks only for `ACTIVE`, still works. The plan's rollback section doesn't say so.
*Fix:* add to the rollback steps: set `UNKNOWN` recipients to `STOPPED` first. Don't use `ACTIVE`, which would call them again.

**6. Low: ten of my 48 changes passed the unit tests, and nine of those I also ran through the harness (without the `SIGTERM` and second-stall cases), which didn't notice them either.**

| Change that no test noticed | Matters? |
|---|---|
| Campaign lock removed from the claim | **Yes:** 20 calls to one number |
| An unknown call no longer counts for a duplicate number | **Yes:** a second call to someone who may have been called |
| Organisation filter removed from the follow-up query, and from the claim's lead read (2 changes) | Yes, as a second line: the campaign and lead are checked before |
| Webhook match ignores the attempt number | A little: a late webhook could change a newer attempt's lead |
| Claim allowed for a deleted lead | A little |
| Attempt number not compared, changed-row count ignored, taken step ignored (3 changes) | No, taken one at a time: each covers for the others |
| First DNC lookup removed | No: `complianceCheck` reads both lists again, and removing that is caught |

*Fix:* one test each for the first two rows (the first needs real Postgres, so in the harness), and for the follow-up query.

**7. Low (read): the outreach route answers a reached trial cap with 500.** `services/calling-service/src/routes/internal.ts:515-538`
`TrialCallCapExceededError` has no branch there, so the recipient is tried again every 5 minutes. Nothing is dialled or charged. Line 537 logs the error text, and a database error from the lead lookup can quote the phone number. Both are older.
*Fix:* answer 429 as `/internal/call` does, and log name and code only.

## Answers to the questions
**1. Locks and order.** Two processes can't both dial one attempt: the campaign lock, the update that only matches the number read, and the unique step key each stop the second. The claim is committed before Vapi is asked. I found no deadlock, by reading the order or in the stress run; if one happened, Postgres would end one side, and the claim is then either not made or becomes unknown.
A claim can't stay open for good while `core` runs: the sweep makes it unknown after 2 minutes. Unknown blocks on purpose. A lead can be scheduled again; an outreach recipient can't (in the plan).
One theoretical path (*run, forced*): `io` freezes for over 2 minutes between claim and request, the customer schedules the lead again, and `io` then wakes up. That gives two calls. It needs a deliberate re-arm, and I accept it.

**2. Trial cap.** By the number of requests between check and claim. In normal use that is a few: two campaign runs per organisation by default, the outreach worker, and one per follow-up run. A customer can start follow-up runs on many campaigns at once, so there is no fixed limit except the plan's monthly quota, which is exact. Finding 3.

**3. `call.name`.** No practical way. The match runs only after the signature check, needs an exact random UUID, and changes only that attempt, inside its own organisation. Customers can't set the name. An accepted or released attempt is not touched. The harness covers this across organisations.
Today no Vapi webhook gets through at all (CAL-088), so until that is fixed an unknown call stays unknown. That is safe.

**4. `sequenceId`.** Not today. The only caller takes it from the recipient's own sequence, and enrolment checks the organisation. A caller inside the network could take another organisation's step (*run*): that recipient then isn't called and is tried again every 5 minutes. It reads and charges nothing of theirs. Internal routes without a login are CAL-082. Putting the organisation in the step key would close it.

**5. 500 answers with `err.message`.**

| Where | Who sees it |
|---|---|
| calling-service `routes/internal.ts:365` and `:538` | Only our own services. The campaign worker and follow-up run use the status, the outreach worker too; none passes the text on |
| `routes/internal.ts:72` (number pool) | platform-service. Not changed here |
| campaign-service `routes/campaigns.ts:96, 118, 151, 185, 258, 312, 444, 468, 490` | The logged-in customer. Older (CAL-022). Line 185 now also covers the unknown-calls query, whose text could name only their own organisation and campaign |

Start no longer returns the text, and claim errors keep only a code. The Vapi webhook answers fixed texts.

**6. Second call or overwritten result.** Not for the same attempt. A worker with an old `runId` gets 409, and its writes match only a waiting lead on the same attempt. A follow-up run without `runId` is still protected by the attempt number. The exceptions are findings 1, 2 and 4, which concern schedules and cancel.

**7. `unknownSince`.** Yes. It isn't stored; it is read from `ContactAttempt` by organisation, campaign and current attempt (`campaigns.ts:170-182`). Attempts are written with the organisation of a lead that was checked first. Export and deletion are scoped too. The harness and a unit test cover the read.

**8. Consent age.** Not a regression. `main` never checks it either, only `consentGiven`, and it is read again before each dial, as is do-not-call. A postponed call is at most 7 days overdue. Whether consent should expire is a legal question for all calls.

**9. Postponed calls.** Yes to all, with one limit:
- **Spend cap:** asked before each run; 402, 500 or a cut connection start nothing (*run*). As with Start, it reserves $1 a run for up to 500 calls, so it is no cap per call. That is the plan's known go-live follow-up.
- **7 days, organisation status, cancel:** *run*; none of these started a call.
- **Calling hours:** checked in the worker just before it asks calling-service. calling-service has no check of its own (CAL-090).
- **DNC, consent, quota:** read again in calling-service right before the claim.

**10. Migration.** Safe. It only adds things. The new enum values aren't used in the same transaction, which Postgres 12 and later allow. It briefly blocks writes to `Lead` and `Organization` and waits for open writes, so writes queue behind it for as long as the longest open transaction. Old code ignores the table. Run it with no campaign running, as the plan says: a new `core` beside an old `io` has no claim. For rollback see finding 5.

**11. Shutdown.** Calls are neither lost nor repeated: `core` hands its job back, and `io` marks a hanging call unknown (*run*, exit 0 within the limit). Other jobs still running at 20 s are cut and rerun, as before; for number purchases, billing and email that is the known follow-up work and PR 2. Processes without a worker don't get the handler (*read*).

**12. Tests.** Mostly yes. The vendor table, spend cap, 7-day limit, window, consent, quota and run check are all noticed. Finding 6 lists the gaps.

**Tenant isolation, secrets, charges.** Queries on the changed paths are scoped, except those by an attempt's own id, which comes from us or a signed webhook. The Vapi key still comes from `getServiceSecret`. The unit is taken in the claim and given back only on release. No numbers or step keys are logged by the new code.

## Not checked
- Criterion 12 (`docker compose up -d` during a campaign), which the plan assigns to this review. It still has to be done.
- That real Vapi webhooks carry `name`, and real vendor errors.
- The frontend: I read it, but ran neither its type check nor a browser.
- The CI job itself; I ran its script on Postgres 17, CI uses 15.
- The follow-up run's missing result route, as agreed.

I edited no code in the worktree. The changes were made in a copy, now deleted, and my Postgres and Redis are stopped. `git status` shows the same generated Prisma files as before, plus this review.

## Summary for the human
After a restart, crash or double click, nobody is called twice for the same step, and leads that weren't reached are called later. If we can't tell whether a call went out, the person is held and shown to the customer, as you decided. The migration is safe to run while no campaign is running. Before the merge I recommend one small fix: if two leads share a number and one is scheduled for a later day, the person can still be called twice, and a lead scheduled during a running campaign can be called too early. It also means that Start leaves out retries that aren't due yet. The other points can go to the backlog.

## After the review (main session, 2026-12-25)
- **1 and 2: fixed.** A retry or follow-up scheduled for later is not waiting, in the claim, the worker and Start; the page's count follows. Start therefore no longer calls retries before their date. Kavinda is told in the PR, which they merge.
- **3: fixed.** The trial cap is counted again inside the claim (`trialCap.ts`), after the charge.
- **4: fixed** for a cancel during the follow-up run. Follow-ups of a campaign that was cancelled earlier still run when asked for.
- **5: fixed** in the plan's rollback steps.
- **6: tests added** for the campaign lock and the trial cap (restart check, real Postgres; both fail without the check) and for unknown calls as duplicates. The other survivors are accepted.
- **7: fixed.** 429 for the trial cap, and the log holds no error text.
- Criterion 12 is still open: it needs the compact stack in Docker.

## Re-review
Commit 6ff27ff only. security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Findings 1 to 5 and 7 are fixed, and the tests that mattered most in finding 6 are there. Nothing below blocks the merge. Criterion 12 is still open.

**Run** in a new copy, now deleted, with my own Postgres 17 and Redis: the restart check passes (34 cases, one known failure), and so do the unit tests of calling-service (453) and campaign-service (210). Of 9 changes that break the fixes, 7 were caught.

- **Scheduled for later.** The claim, the worker, Start and the page follow the same rule. A lead scheduled for later keeps its status and date, so nobody is lost or called early. It shows on the follow-ups page. When its time comes, someone still has to start it, as before; only calls postponed for calling hours or best time start by themselves.
- **Trial cap.**
  - *Count:* 25 times 30 requests at once gave exactly 20 calls each time (*run*).
  - *Refusal:* it rolls everything back: no attempt, no unit, and the lead still waits (*run*).
  - *Deadlock:* none in the Postgres log. The new count only reads.
  - *Campaign worker:* pauses the campaign as `PAUSED_QUOTA`, with the remaining leads untouched (*run*).
  - *Outreach worker:* dials nobody and tries again every 5 minutes (*run*).
- **Cancel.** A follow-up run checks before each lead and stops. A call already past that check can still go out just after the cancel, so the comment at `campaigns.ts:459` promises slightly too much for follow-ups.

**Notes, all Low**
1. **Sandbox (run):** with 0 units there is no lock on the usage row. Campaign calls stay at 20 because of the campaign lock, but 30 outreach requests at once made 26 sandbox calls. No real call is made and nothing is charged, so I accept it.
2. **Order of the two counts (read), `services/calling-service/src/services/trialCap.ts:34-39`:** a call recorded between them is missed by both, so one call too many is possible in theory. I couldn't provoke it, even with a 40 ms pause between the counts. Counting the attempts first removes it: a call is then counted twice at worst, never missed.
3. **Outreach at the trial cap (read):** the recipient stays `ACTIVE`, and the 5-minute retries go on until the customer upgrades; then the calls start by themselves. The same already happens at the monthly quota. Worth a backlog entry.
4. **Tests:** nothing notices when the trial recheck is removed from the outreach claim, or its 429 answer. One test each would do.

### After the re-review (main session, 2026-12-25)
- **1 and 3: fixed.** Attempts are counted before call logs, and the outreach claim's trial cap has a test. The comment on cancel says what it does.
- **2:** on CAL-165.
- CI found that the deletion check didn't know `ContactAttempt`. Deletion already erased it; the check now proves it.
