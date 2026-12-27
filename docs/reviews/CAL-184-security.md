# CAL-184 security review: an import leaves a running campaign running; a call matched late keeps its dial time (CAL-225)

Branch `cal-146-call-facts`, commit fc16d24 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the tests of campaign-service and calling-service, also against changed copies in a temporary directory. *Read* means by reading only. No database or vendor was used.

## Findings

### 1. Low, new: the CAL-225 test usually passes without the fix
`services/calling-service/src/__tests__/callClaim.test.ts:727-732`. The dial and the report happen within about a millisecond, so both times are often equal. With the `createdAt` line removed from `callClaim.ts:420`, the test still passed in 4 of 6 runs (*run*).
*Fix:* move the attempt's `claimedAt` back an hour before the webhook, as line 351 of the same file does. With that, it passed with the line and failed without it, both times (*run*).

### 2. Low, older, now more visible: `running: false` can leave out that the new leads wait
`services/campaign-service/src/routes/campaigns.ts:239-243`. Start reads its leads, asks for the spend cap, and only then sets `RUNNING`. An import saved in between answers `running: false`, but its leads aren't in that run (*read*). Nobody is called wrongly; the leads stay `NEW` until the next Start, and the customer isn't told.
*Fix, optional:* none in the code; the page could always say that new leads are called at the next Start.

## Older than this branch
- **Low:** an import into a completed campaign sets it to `READY`. The sweep only starts postponed calls of `COMPLETED` campaigns, so those then wait for Start (*read*). It causes fewer calls, never more.
- Finding 2's gap itself.

## Answers
- **Can an import cause a call nobody started?** No path found (*read*). A run calls only the lead ids fixed in its job at Start. Retry rounds and a restart reuse that job. The sweep starts only postponed leads that are due, never `NEW` ones, and follow-ups take only due retries and follow-ups.
- **Races.** The status is checked in the write itself. If the run ends or is cancelled first, the campaign becomes `READY`, which starts nothing. If the import is first, the run ends normally as `COMPLETED` (*read*).
- **Locks.** The import only inserts leads and then updates the campaign. The claim locks the campaign and then changes existing leads, which the import never locks. The foreign key's lock doesn't conflict with either campaign lock, so no deadlock was found (*read*).
- **`running: true`.** It can be out of date a moment later; the leads then still wait for Start, as the message says (*read*).
- **Earlier `createdAt`** (*read*). Lost reports: the timer may read such a call at once, but leaves a call that ended under 5 minutes ago to the report. 24-hour limit: a call first matched more than a day after its dial is saved without follow-ups, like any other call. Qualification: an old talk no longer counts as newer, which is the aim. Trial cap: it counts rows without dates, so nothing changes. Statistics: day and hour are now those of the dial; a call matched only after the nightly rollup of its day is missing from that rollup. Retention: no deletion by call date was found.
- **Tenant isolation.** The new write is scoped by the verified organisation. The attempt is still matched only after the signature check (*read*).

## Backlog claims
- **CAL-146, CAL-152, CAL-176:** true in the code, and all on `main` (*read*).
- **CAL-211:** true for our side: the attempt's id is sent as the call's name, and a signed event with it settles the call. The statements about Vapi's documentation weren't checked.
- **CAL-225:** the index on `CallLog.leadId` is indeed still missing.

## Checks
All 505 campaign-service and 1108 calling-service tests pass, and both typecheck (*run*). Removing the status check or the `running` answer each made an import test fail (*run*). No test runs an import and a run together; that part is read only. The frontend, one changed text, was only read. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. Importing leads no longer stops a running campaign, and the new leads are called only after someone presses Start again. The one thing worth fixing is the test for the dial time, because it would usually not notice if that fix were lost.

## After the review (main session)
1. The test now uses an attempt from an hour before. 2. The page always says that new leads wait for the next Start.
