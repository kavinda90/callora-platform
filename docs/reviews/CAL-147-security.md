# CAL-147 security review: a deleted sequence step

Branch `cal-147-deleted-step`, commit afc5e34 against `origin/main` (ce6cfe8). Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. **It starts calls that main doesn't make, so the owner must approve it before it is merged** (see "New calls").
Finding 1 should be fixed in this branch.

*Run* means the real tick functions with a fake database, queue and calling-service. *Read* means by reading only.

## New calls

Yes, from the first tick after deployment, in outreach sequences with only calls and waits, which run today. The calls are to:
- people waiting at a step that has been deleted, in a running sequence, whose due time hasn't come yet; in a paused one, after the customer resumes it;
- everybody in a sequence whose first step was deleted before the launch. On main they are all marked completed at launch, with no contact.
  Now they get the next step, after its own wait (*run:* 3 days for a wait of 3).

On main these people get nothing more. The customer did write these steps and launch or resume the sequence, but calls that ended silently now happen.
People already marked completed aren't revived. The do-not-call, consent, calling-hours, quota and trial checks in calling-service are unchanged.
Cold email is off, so no email starts now; once it is on, the same applies to emails.

## Findings

### 1. Medium: an unclear or running contact no longer stops the later steps if its step is deleted
`services/notification-service/src/workers/outreachOrchestratorWorker.ts:217-224`, `coldSequenceTickWorker.ts:93-103`. The person is moved on without a
look at the claim of the deleted step. CAL-081 and CAL-169 say: if a contact may have gone out, no later step follows.
- *Run,* call: the deleted step's call is claimed, unknown or accepted, but the answer never reached the recipient. The next step's call is made in the
  second tick, at once if its wait is 0 days. On main (*read*): completed, no call.
- *Run,* call still being placed while the step is deleted and another tick runs: the person is moved on, the "unknown" answer is then dropped, and the
  next call follows.
- *Run,* email: the same with an unknown send. A held person has no due date, but an out-of-office reply sets one (*read*, `coldReplyWorker.ts:235-241`).

It takes a crash, timeout or slow answer, and then a pause, a deletion and a resume before the person is looked at again. So it is rare, but the
result is two calls close together.
*Fix:* before moving on, read the `ContactAttempt` of the old step by its key (organisation, sequence or recipient, `currentStep`, number or address).
`UNKNOWN`: hold as today. `CLAIMED`: look again in 5 minutes. `ACCEPTED`: count the wait from `claimedAt`. None or `RELEASED`: move on as now.

### 2. Low: the new date can overwrite an out-of-office delay
`coldSequenceTickWorker.ts:94-100`. *Read:* if the reply worker sets the date 7 days ahead between the scan and this write, the write puts the earlier
date back. A very short moment, and only once cold email is on.
*Fix:* add `nextSendAt: r.nextSendAt` to the `where`; the same with `nextActionAt` in the outreach tick.

### 3. Low: after step 0 is deleted, the first email isn't treated as a first one
`coldSendWorker.ts:336`, `coldSendAdhoc.ts:255` (`order === 0`), not changed here, but reached now. *Read:* that email carries the tracking pixel that
first emails leave out (`coldEmailRender.ts:165`) and skips the link rule for first emails (`spamLinter.ts:153`). The unsubscribe link and header are there.
*Fix,* before cold email goes live: "first" means that the person has no earlier sent email in the sequence.

## Answers

1. **Twice, too soon, or after a stop.**
   - *Stopped:* replied, unsubscribed, stopped, booked, unknown or completed: never moved, no call (*run*). Do-not-call is checked at the dial.
     Paused or deleted sequence: nothing happens (*run*).
   - *Too soon:* the new date is the old one plus the next step's wait, and an old date only makes the next step due now if that time has passed too.
     If several steps in a row are deleted, only the remaining step's wait counts; the deleted ones' waits are gone, as the page then shows.
   - *Same step twice:* two ticks at once move a person once (*run*). The order can't be edited, and new steps go at the end. A new step can take the
     number of a deleted last one; a person waiting there gets it on the old date, whatever its wait (*run*). Main does the same.
   - *Queued cold-send jobs* of the deleted step find no step and do nothing (*read*, `coldSendWorker.ts:249-255`).
2. **New calls or emails:** calls yes, emails not while cold email is off. See above.
3. **Hidden helper sequences:** not affected. The cold tick leaves them out by name (*run*), and `coldSendAdhoc.ts` doesn't use the changed lookup.
4. **For ever:** no. Each move goes to a higher step, so it ends at the last one, and with none left the person is completed (*run*).

Tenant isolation: the steps are read by the recipient's own sequence. The outreach write also names the organisation; the cold one goes by the id just read.
Off-limits files: none changed. No secrets, migrations, dependencies or new personal data in logs.
*Run:* all 2,229 tests of notification-service pass, and it typechecks.

## Summary

Deleting a step no longer ends the sequence for the people waiting at it, and nobody who has stopped is contacted. The change does make calls that
don't happen today, so it needs the owner's yes before merging. One gap should be closed first: if the deleted step's call may already have been made,
the next call must not follow as if nothing had happened. The two low notes only matter once cold email is on.

## After the review (main session)
1. Fixed: before anybody is moved on, `lib/deletedStep.ts` reads the attempts of the deleted step (call and email). Unclear: held. Under way: looked at again in 5 minutes. Went out: the wait counts from then.
2. Fixed: the write applies only if the date is still the one that was read.
3. Filed as CAL-219, before cold email is switched on.

The user is asked before this is merged, because it starts calls that main doesn't make.

## Re-review of commit 7814807 (security-reviewer, 2026-12-26)

**Verdict:** FAIL (block) until finding 4 is fixed; it is one line. The outreach part, which runs today, is right. The owner's approval of the new calls
is still needed.

### 4. High, once cold email is on: holding a cold-email person fails, and stops cold email for all customers
`services/notification-service/src/workers/coldSequenceTickWorker.ts:101-103` writes `status: "UNKNOWN"`, but `ColdRecipientStatus` has no such value
(`shared/src/prisma/schema.prisma:1096-1105`; the migration added it only to outreach recipients and cold sends). The real database refuses it. Nothing
catches the error, so the tick ends there; the person stays due and comes first again in each later tick.
*Run,* with the fake database made to refuse values outside the enum: three ticks, three errors, and another customer's due email is never queued.
The generated Prisma types refuse the value too, but the service's typecheck passes, and the new test passes because the fake database takes any status.
Cold email is off, so nothing breaks today.
*Fix:* hold as `coldSendWorker.ts` does (`hold`): `{ nextSendAt: null }`, and leave the status `ACTIVE`, so that replies and opt-outs still work. Expect that in
the test for the cold kind. If an out-of-office reply sets a date again, the next tick holds the person again.

### Findings 1 and 2
- **1, outreach: fixed** (*run*). Unknown: held, no call. Claimed: looked at again in 5 minutes, still at the old step. Accepted: the wait counts from the claim.
  Released: moved on. A call still being placed while its step is deleted: the "unknown" answer now holds the person.
- **1, cold email:** claimed, accepted and released are right (*run*); unknown is finding 4.
- **2: fixed** (*read*). Both writes require the date that was read.

### Keys
- *Call:* the same as in `callClaim.ts` (`outreach:<sequence>:<step>:<number>`). Both sides use `parsePhone`, and calling-service claims only numbers it can
  read. *Run:* seven ways of typing one number, with full-width plus, special dashes and spaces, all find the attempt.
- *Outreach email:* the same function as the claim; capitals don't matter (*run*). *Cold email:* the same function, by recipient and step.
- The lookup is limited to the recipient's organisation.

### Held or looked at again for ever
- *Claimed:* ends. Two sweeps turn abandoned claims into unknown, and the person is then held (*run* with the state changed by hand).
- *Unknown:* an outreach person is held for good, as on main when the step still exists. An opt-out still reaches them.
- *A changed date:* the write does nothing, and a later tick reads the new date.
- Two people in one sequence with the same number share the attempt, so both are held. Main does the same.

*Run:* all 2,239 tests of notification-service pass, and it typechecks; neither shows finding 4.

## After the re-review (main session)
Finding 4 is fixed as suggested: a cold-email person is held with `nextSendAt: null` and stays `ACTIVE`. The new tests now also check every status they leave against the schema. The reviewer hasn't looked at this again.

## Second re-review, commit 1e7de8e (security-reviewer, 2026-12-26)
**Verdict:** PASS; finding 4 is fixed, and nothing new was found. *Run,* with the fake database refusing values outside the enum: no error, the other customer's due email is
queued, the next scan doesn't find the held person, and after an out-of-office date they are held again. The owner's approval of the new calls is still needed before merging.
