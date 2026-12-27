# CAL-223 security review: late call results are followed up, and a demo number works again after an uncertain call

Branch `cal-223-late-results-demo`, commit 2fde0cc against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
Decision: `docs/decisions.md` D-021, points 3 and 4.

**Verdict:** PASS WITH NOTES. Nothing dials by itself because of this change, and every check still runs before a second demo call.

*Run* means the real code with a fake database, queue and Vapi. *Read* means by reading only. The Postgres checks were not run again here.

## Findings

### 1. Low: a result without a transcript, found by the timer, uses up the follow-up of the full report
`services/calling-service/src/services/callResult.ts:173` (and the note at 134). *Run:* the timer read an ended call as COMPLETED with no transcript 20 minutes
after its start, and queued the job. The report then brought the transcript, which was saved, but its job had the same id. *Read:* BullMQ ignores an id it still
has, also of a finished job (kept for up to 7 days or 1,000 jobs), and the first job does nothing without a transcript. So that conversation gets no score,
summary or qualified-lead email, and the GoHighLevel note may lack the transcript. Before this change the timer queued nothing, so the report's job ran. It is
rare: the call must be over for 5 minutes, if Vapi gives its end, and Vapi must have the transcript later. Nobody is called or charged twice.
*Fix:* queue nothing when there is nothing to qualify: `if (followUps && (transcript || status !== "COMPLETED")) await queueCallCompleted(...)`, with a test for
"timer without a transcript, then the report". The note may stay as it is.

### 2. Low: an older call's result can replace a newer call's score
`services/lead-service/src/routes/internal.ts:119-134` (not changed here, but the timer now reaches it). *Read:* a customer can schedule a person again by hand
while the first call's result is missing. If the second call made the lead QUALIFIED and the first result is found after that, within 24 hours, its score is
written over the newer one and the status can go back to CALLED. A late report from Vapi already did the same. No call or email to that person follows.
*Fix:* a backlog item: pass the call's id to `/internal/qualify`, and write the score and status only if it is the lead's newest call.

## Answers

1. **A: does anything dial or email by itself?** No dial (*read*). The job sets PENDING_RETRY with a time in the future; the sweep starts only postponed calls
   (PENDING_CALL_WINDOW), and a run that is going on refuses a lead whose attempt number has changed. Only Start or "Run follow-ups" calls. One email can follow:
   the qualified-lead notice to the customer's own admin, once per call, as after a report on time. The outreach callback is unchanged.
2. **A: one retry?** Yes, in any order (*read*; the Postgres check covers timer first, then the report twice). Of all who bring the result, one finds the call
   open. If the first job is finished or removed and a second one runs, the lead is no longer CALLED, so its time isn't moved.
3. **A: a lead that changed meanwhile** (*read*). Called again: the attempt number differs, so no retry; for scores see finding 2. Opted out: no retry and no
   email, and the opt-out in the result itself is saved first. One Gemini request is still made, as before. Stopped campaign: the lead becomes due but waits
   for a press. Closed organisation: only costs are saved, with no job, note or text. Blocked for payment: Start and the dial refuse.
4. **A: costs at the first deploy** (*read*). Calls older than 24 hours are only saved. Younger ones are read at most 100 per 5 minutes, and each finished
   conversation makes one qualification, after the plan's token limit and the spend cap. Transcript search is switched off in code, so there are no embeddings.
5. **B: the second press.** *Run:* two presses together after 15 minutes gave one new call, one unit, and the same id for both. The sweep's change from CLAIMED to
   UNKNOWN doesn't change the next number, because only released attempts are left out (*read*). A report of the first call after the second settled the first
   attempt; the second stayed the running one, and usage stayed 2. An opt-out in that report refused the next press.
6. **B: checks before the second dial.** *Run:* do-not-call entry, Blacklist, calling hours, monthly quota, trial limit and a failing spend check each refused
   it, with no claim and no unit. Both calls count for usage and for the trial limit, and each takes its own share of the spend cap (*read*).
7. **B: only a press?** Yes (*read*). `POST /api/demo/call` is the only place that makes a demo claim, and the same request sent again is stopped at its lead.
8. **What stays open by decision.** If the first call did take place and Vapi never reports it, an opt-out spoken in it is unknown at the second press. D-021
   accepts this. A call that Vapi did accept is still read first, and the number is refused while its end can't be read.

## Tests
The changed tests prove the new rules: 15 minutes, the 24-hour limit on both sides, the note, the job and no dial. The Postgres check now also proves that the
retry's time isn't moved. Nothing important was weakened. Comparing job ids as a set is right for BullMQ, but it hides finding 1, for which there is no test.

## Checks
Typecheck of calling-service is clean, and the existing demo and lost-result tests pass. No off-limits file, migration, dependency, secret or personal data in the
diff. Signature checks and tenant scoping are unchanged. Temporary probes were removed.

## Summary for the human
The change does what you decided. A result found within a day makes people due again, but nobody is called until the customer presses a button. An uncertain demo
number can be called again after 15 minutes, by a press only, and every do-not-call, calling-hours, quota and spend check runs again. It can be merged. One small
fix is recommended first: if the timer finds a finished call before its transcript exists, the later full report is no longer scored. The second point is older
than this change and can go to the backlog.

## After the review (main session)
1. Fixed: such a result queues nothing, and the full report's job runs.
2. Filed as CAL-224.
