# CAL-210 security review: calls whose report never arrives

Branch `cal-210-lost-reports`, commit a13a6e7 against origin/main. Reviewer: security-reviewer, 2026-12-26.
Plan: `docs/plans/CAL-210-lost-reports.md` with its Log.

**Verdict:** PASS WITH NOTES. Fix finding 1 before merging. Finding 2 is worth doing with it. Finding 3 is for the owner to know.

*Run* means I ran it at unit level: the real webhook, timer, result saving and Vapi client with the tests' fake database and fake Vapi.
*Read* means by reading only. Nothing was tried against Vapi or a real database.

## Before merging

### 1. Medium: a wrong answer from Vapi gives calls up for good
`services/calling-service/src/services/vapiClient.ts:292`, `services/calling-service/src/workers/lostReports.ts:66-78`.
After a day, 400, 404, 410 and 422 all close a call as `UNKNOWN`, and the timer never asks for an `UNKNOWN` call again. But 400 and 422 say
that Vapi didn't accept our request, not that the call is gone. A 404 for every call can also mean that our key belongs to another Vapi
account. Since these answers no longer open the breaker, 100 calls are given up per round instead of about five.

*Run:*
- Two old calls, one with a spoken opt-out. One round answered with 400, or with 404, then Vapi right again: both calls stay `UNKNOWN`,
  neither is asked for again, and the opt-out isn't saved.
- A demo number whose last call Vapi answers with 400: a new press is refused with 503, on main too. After the timer's round the same
  press gets 202. So the timer lifts a refusal that CAL-208 made on purpose; there only 404 and 410 let a press go on.

It is reported, once per round, and the rows can be put back by hand. That is why it isn't high.

*Fix:*
1. In the timer, give up on 404 and 410 only. After 400 or 422 leave the call open; it is asked for once a day. The breaker rule can stay.
2. Collect the calls to give up, and write `UNKNOWN` after the loop only if Vapi returned at least one call in that round, or there are fewer
   than ten. Otherwise only report.

Tests: 400 and 422 after a day stay open; a round of nothing but 404 gives nothing up.

## Worth doing now

### 2. Low: the undo can remove a second report's save
`services/calling-service/src/services/callResult.ts:43-56`, `:114`, `:129`. `reopen` looks only at the status. If a second result was saved
in between with the same status, the undo removes that one too, although its sender already got 200.

*Run,* first check of the organisation passed, the second one failing for whoever came first:
- **Report and report:** the second gets 200 and queues the job, then the first undoes the save. The call is open without words, with a job
  queued. The first report, sent again, saves everything.
- **Timer and report:** the same, and the report isn't sent again. The timer reads the call an hour later, and only saves it.

*Read:* the job that finds the call open does no harm, but it uses up its id (`callCompletedWorker.ts:256`, `lib/queue.ts`). The retry
or the qualification is then lost. No opt-out is lost and no words come back. It needs a failed database read and two results at the same moment.

*Fix:* put the claim and the second check in one `prisma.$transaction`, reading `gdprDeletedAt` through the transaction. If the check
throws, the save is rolled back, a second result waits for the row and then counts as the first, and `reopen` isn't needed. It also
closes the gap where the process stops between the save and the check. An erase at that moment waits for the row and then redacts it.

## For the owner

### 3. Low: "only saved" can still lead to one Gemini request
`services/campaign-service/src/workers/scorecardWorker.ts:16-36`. *Read:* the nightly scorecards take every call of the last 24 hours that
has a transcript, whoever saved it. A result that the timer finds within a day is therefore scored once, on the customer's usage. That is the
same as for a call reported in time, with the token limit, spending cap and blocked check in place. The plan says it only for older calls.

*Fix:* none in the code. Say it in question 1, so that "only saved" isn't read as "costs nothing".

## Answers

1. **A timely report.** Nothing is lost or weakened.
   - The signature check, matching by attempt and the answers for unknown calls and other events are unchanged.
   - The opt-out is still first, and a failure there stops everything with 500. Closed organisations keep costs only.
   - The booking is read before the outreach tag is overwritten, as before. The outreach result is sent at any age.
   - New: note, alert and index go out for the first save only. If the process stops right after the save, a report sent again doesn't make up
     for the note and the alert. The plan accepts that.
2. **The undo.** Apart from finding 2:
   - The demo page and the timer change nothing if they come second, so they can't be undone.
   - After an erase, the undo restores what was there before the claim: no words for an open call, only the outreach tag. A closed
     organisation's call then gets costs only.
   - A call can stay open only as long as the check itself keeps failing. It is read once an hour, then once a day, and each failure is reported.
3. **Two at once.** The opt-out is an upsert. Usage is taken with the dial and not here. Costs are set. The job has one id. Prompt
   counts change in one transaction, and only for a trial that is still pending. Alert and note belong to the first save. The branch's
   tests hold both writers at the same step, and I read that they really overlap.
4. **What the timer can start.** No call, no email, and no charge beyond finding 3.
   - It writes the call log, an opt-out, an alert row that is only listed for the customer, the prompt counts and the outreach result. The last
     one can only stop a sequence or mark it booked.
   - The lead changes only through an opt-out. The sweep starts postponed leads only, and Start and "Run follow-ups" choose by the
     lead's status, not the call's.
   - `TIMER_FOLLOWS_UP = false` holds for the job, the note, the index and the job after a failed undo.
   - An unanswered or voicemail call leaves the lead `CALLED` with no retry due, exactly as a lost report does today. That blocks no
     other lead. A report that still comes within 24 hours makes the retry due.
5. **Tenant isolation.** The timer reads across organisations on purpose. Everything after that uses the organisation of the call's own
   lead, including the booking. The branch's tests cover two organisations in one round. A blocked organisation's results are saved, as with the
   webhook; a closed one's words aren't. Sandbox calls are left out in the query and in both demo routes.
6. **Load and breakers.**
   - One request at a time, 100 a round, never two rounds at once. The first outage ends the round, and the reads can't stop a dial.
   - `notIn` grows by 100 a round and an entry lives a day at most, so it holds 28,800 ids at most. That is under PostgreSQL's limit of 32,767
     values, but not by much: `BATCH` must not be raised, nor the interval lowered, without changing this.
   - The full read of `CallLog` is fine at launch. The index named in the plan should follow when the table grows.
   - In the other read breaker, 400 to 422 not counting is right: those answers are quick and concern one call. The vendor metric now shows
     them as "ok"; the error log still has them.
   - A shutdown waits for the call in hand. A read can take 15 seconds, and the process ends after 20 at the latest.
7. **A wrong answer.** The read is trusted like a signed report: it comes over TLS from a fixed address, with our key, for an id that Vapi gave
   us. Apart from finding 1, an answer without a status counts as still running, and an empty one ends the round. The new log lines and error
   reports hold ids, names, codes and counts, no words or numbers.

No off-limits file is changed: no migration, workflow or setting.

## What I ran

calling-service tests 1078 of 1078, root tests 1489 of 1489, typecheck of calling-service and the io bundle, and 4 probes in temporary
test files, now removed. Not run: the crash checks (GitHub runs them), Vapi, a real database. The transaction in finding 2 is a
proposal I haven't tried.

## Summary

The change closes a real gap: a spoken opt-out is now found even if Vapi's report never arrives, also in old calls and for closed
organisations. A report that comes in time is handled as before, and the timer can't call or email anybody. One thing should be fixed
first: an answer that only means "I don't accept this request" must not close a call for good, because an opt-out in it would be lost
and a demo number would be free to call again. The undo has a rare gap that one database transaction would close. The owner should
know that a result found within a day still gets its nightly scorecard, at the usual small cost.

## After the review (main session)
- **1 fixed:** only 404 and 410 give a call up, and `UNKNOWN` is written after the round. If Vapi knew none of ten calls or more, nothing
  is given up and an error is reported. A 400 or 422 leaves the call open, to be asked for daily.
- **2 fixed as proposed:** the save and the second closed-organisation check are one transaction. `reopen` is gone.
- **3:** told to the owner with question 1.

## Re-review

Commit 824862a against a13a6e7. Same reviewer, 2026-12-26.

**Verdict:** PASS WITH NOTES. Findings 1 and 2 are fixed. Nothing new has to be fixed before merging; R1 is small and worth doing with it.

How two transactions behave together on PostgreSQL is *read*, not run: the tests' fake database takes a failed transaction back, but doesn't
imitate two at once.

### New, both low

**R1. The check for a wrong key judges on too few calls.** `services/calling-service/src/workers/lostReports.ts:68-69`, `:92`. Only calls over a day
old count towards the ten, and a round that ended early is judged like a full one. *Run:*
- 5 old and 20 young calls, all answered 404: the 5 are given up, although Vapi knew none of 25.
- 30 old calls, nine answered 404, then an outage or the stop signal: the nine are given up.

It needs a key of another account that Vapi answers with 404. It is reported, and the rows can be put back by hand.

*Fix:* count every 404 and 410 in the round, young calls too, and compare that number with `SUSPICIOUS`. If the loop ended early and Vapi
returned no call, give nothing up. Nine or fewer calls in a full round can still be given up; that is acceptable.

**R2. The save now fails sooner when the database is busy.** `services/calling-service/src/services/callResult.ts:93`. *Read:* with Prisma's defaults
a transaction waits 2 seconds for a connection and may last 5. No `connection_limit` is set, and the io bundle shares one pool (CAL-047).
*Run:* the transaction refused once gives 500 and an open call, and the report sent again does everything once. If Vapi doesn't send
it again, the timer finds the call, but only saves it, so the retry or qualification is lost.

*Fix:* none needed now. Add this transaction to CAL-047.

### What was asked

1. **The erase at the same time.** No order leaves words behind.
   - **Marked before the check in the transaction:** the check sees it, because each statement reads what is committed by then. The words
     are replaced before anybody else can see them.
   - **Marked between the check and the commit:** the words are committed. But the erase is a later transaction than the mark, so its
     update starts after the check. It either sees the saved words, or sees the open row, which matches too because its words are empty,
     waits for the save, looks at the row again and clears it.
   - **The one row it would pass without waiting** is one that is already `[REDACTED]`. An erase had then finished before, so the mark was
     there long before the check, and the check finds it.
   - The late erases, 15 minutes later and daily, use the same statements.
2. **Two reports at once.** The second waits for the row. If the first commits, it is a repeat; if the first is rolled back, it is the first.
   A failed repeat takes back only its own write.
3. **Locks and connections.** The transaction locks one row, the call log, and holds nothing while it waits for it. The organisation is
   read without a lock. So it can't be part of a deadlock with the erase, the claim or the job. All its queries use the transaction's
   own connection, and no request to another service is made inside.
4. **A long erase.** It can hold the row for minutes. A result then fails after 5 seconds with 500 and is saved by a later report or the
   timer. The organisation is closed by then, so only costs are late. The opt-out is saved before and doesn't depend on this transaction.
5. **A report that always gets a 500.** Only while the database refuses the write or the check every time, as on main. The timer then tries
   once an hour, later once a day, and reports each failure. No job is queued for a call that wasn't saved, which is right: it
   would use up its id on an open call.
6. **The loop ends early.** `gone` is still written, once, and only where the call is still open, so a report that came in between stays. If the
   process is killed before, the calls stay open and are asked for again. See R1 for the wrong-key check.
7. **Finding 1.** 400 and 422 leave the call open and are asked for daily, so a demo number stays refused. They still don't open the breaker.

### What I ran

calling-service tests 1080 of 1080, its typecheck, the root tests 1489 of 1489, and 4 probes in a temporary test file, now removed. Not run: the crash
checks, Vapi, a real database.

### Summary

Both fixes do what they should. A result is now saved together with the check that its words may be kept, or not at all, and an erase
running at that moment still clears them. An answer that only refuses our request no longer closes a call. What is left is a rare case:
with a wrong key and only a few old calls, those few could still be given up, with an error report.

### After the re-review (main session)
**R1 fixed:** young calls count too, and a round that ended early gives nothing up unless Vapi knew at least one call. **R2** is noted in CAL-047.
