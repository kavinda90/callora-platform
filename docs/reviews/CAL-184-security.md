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

---

# Second review: the same person is added to an outreach sequence once

Branch `cal-184-duplicate-phones`, commit 14c3382 against `origin/main`. Reviewer: security-reviewer, 2026-12-27. Plan: `docs/plans/CAL-184-duplicate-phones.md`.

**Verdict:** PASS WITH NOTES. It can be merged. No refused or opted-out number gets through, and no other customer's data is read. All findings are Low.
The race of two requests doesn't have to be closed now: it can save a copy, but not cause a second call or email.

*Run* means the real route against a private Postgres 17, or its tests with one line of the code changed. *Read* means by reading only.

## Findings

### 1. Low: a corrected number is skipped if the old, uncallable form is still in the sequence
`services/notification-service/src/routes/outreachSequences.ts:230-233`. *Run.* Rows from before CAL-097 can hold a number with an extension, a `00` prefix or a `(0)`. The comparison reads it as the same number,
but calling-service refuses to dial it as written (*read*). If the customer adds the number again, now written correctly, it is skipped as "already in this sequence", and nobody is called.
The same happens to a US number whose digits match an old Singapore number stored without its `+`. New rows can't be like that, since the route refuses them, and nothing is live yet.
*Fix:* for stored rows, use the parsed number only if it is `callable`, otherwise the text as it is.

### 2. Low: two parts of the new read have no test
`:266-268`. *Run:* these changes leave the outreach tests green.
- Without `sequenceId`, someone in one of the customer's sequences could not be added to another one, and the page would say that they are in it. The test "another sequence doesn't count" uses another
  customer's sequence, so the check of the organisation hides this.
- Without `organizationId`. The sequence is checked to be the caller's just before, so this is only a second guard.

*Fix:* in that test, also seed a row in a second sequence of the same customer.

### 3. Low: every request reads the whole sequence
`:266`. *Run,* one new recipient each time:

| Already in the sequence | Time | Longest time the process does nothing else | Memory |
|---|---|---|---|
| 10,000 | 27 ms | 16 ms | 18 MB |
| 100,000 | 0.2 s | 0.1 s | 160 MB |
| 300,000 | 0.7 s | 0.3 s | 340 MB |

That is fine for the sizes expected at launch. Nothing limits how large a sequence can become, and in production this process (`io`) also answers Stripe and Vapi.
*Fix, later:* a limit on recipients per sequence, or a stored key with a unique index. The index would close the race too.

### 4. Low: the comment and the plan say that each copy gets its own call
`:225-229` and the plan. *Read.* Each call and email step is claimed under the sequence, the step and the number or address, and that key is unique. The second copy finds the step taken and moves on without
a call. So this change keeps the list and its counts clean; it isn't what prevents double calls.
*Fix:* correct both sentences, so that nobody later weakens the claim because "duplicates can't happen".

## The race
*Run:* two requests at once with the same 20 numbers saved 32 rows. Before a call or email goes out, the claim described in finding 4 stops the copy (*read*). What is left is a wrong number of recipients on the page.
Close it together with finding 3, not now.

## Checked, no finding

- **Tenant isolation** (*run*): another customer's sequence answers 404, and a row of another customer isn't read, even if it were in the caller's sequence.
- **Refused numbers** (*run*): the check of the number comes before the comparison, so a number that can't be called is still refused with its line and reason, also if it is already there.
- **Opt-outs:** the change only skips more. Someone who has opted out of the sequence isn't added again (*run*). The do-not-call, consent and time checks before a call, and the
  suppression list before an email, are untouched (*read*).
- **Nobody else is dropped** (*run*): old text that can't be read, blank text and addresses in capitals don't block a new entry. The same address with a number, or the same number with an address,
  is still added, and so are two people at one number.
- **A failed save** isn't remembered as present, so a second copy in the same request can still be saved (*read*). The page says "already in this sequence, or could not be saved", which is true.
- **Logs and answers** hold no number or address. No migration, no off-limits file.

Tests run: notification-service 2658 passed, typecheck clean. They fail as they should without the comparison, with the text compared instead of the number, without the address, and without lower case.

## Summary for Kavinda

This can be merged. The same person is now added to an outreach sequence once, however the number is written, and people who opted out stay out. Two clicks at the same moment can still add someone twice
in the list, but they are not called twice. Some small points can be done later.

### After the second review (main session)

Fixed, not looked at again by the reviewer: 1, 2 (another sequence of the same customer) and 4. 3 can wait: a limit on a sequence's size, or a stored key with a unique index.
