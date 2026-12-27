# CAL-222 security review: refused sender domain, spam-check stops, test sends

Branch `cal-222-refused-domain`, commit 10d902b against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while cold email is off. Fix finding 1 before it is switched on.

*Run* means the tests, or cases and changes tried on a temporary copy with the fake database. *Read* means by reading only.
No real database or vendor was used. Paths are in `services/notification-service/src/`.

## Findings

### 1. Medium: the count of five doesn't start again after a resume, and counts stops that weren't about a person's data
`lib/spamStops.ts:11-21`, used in `workers/coldSendWorker.ts:499` and `workers/coldSendAdhoc.ts:384`.
- *Run:* after the pause, each resume followed by a single stopped person pauses the sequence again. It only ends once an email goes out.
- *Run:* a stop caused by the template itself is stored with the same `spam_lint:` reason. Four resumes with a bad template left four rows of the same person.
  After the template was right, one other person's data paused the whole sequence.

Nobody is mailed twice, and a sequence can get going again: each resume gets one person further, and a sent email ends the row of stops.
*Fix:* count only rows created after the sequence's `updatedAt` as it was read for this send: the cold sequence's, or for outreach the outreach sequence's, not
the hidden helper's. A pause, a resume and an edit all move it. Add a test for each of the two cases.

### 2. Low: a customer with two own domains can be paused again although one works
`lib/senderPool.ts` (the sort by share of the daily limit), `workers/coldSendWorker.ts:576`, `workers/coldSendAdhoc.ts:449`. *Read:* a refusal doesn't count towards the
limit, so the refused domain can stay the least used and be picked again after a resume. It ends when the domain is checked: by the customer's verify button, or by the daily job.
*Fix:* none needed for the merge. Later, read the domain from Resend after such a refusal, so that its flags are right before the resume.

### 3. Low: the customer isn't told why
`lib/pauseBlockedOrgs.ts:25`. *Read:* the reason is only in the audit log; the frontend has no text for any `WORK_PAUSED_` reason. Someone who only presses resume is
paused again. Older than this change for the other reasons. *Fix:* show the latest reason on the sequence page, as a backlog item.

### 4. Low: the tests miss some cases
`__tests__/emailClaim.test.ts:1070-1133`, `__tests__/testSendAndAutomation.test.ts:217-234`. *Run:* all 184 tests of the two files still pass when
- `organizationId` is removed from the query in `spamStops.ts`;
- the oldest five rows are read instead of the latest;
- QUEUED rows count as sent;
- any owned domain counts as the customer's own;
- a test send without a mail server keeps its reservation.

*Fix:* add an older SENT row before the stops, a QUEUED row, rows and a domain of another organisation, and a test send without a mail server.

## Answers
- **Tenant scope.** Holds (*read*). The query and both pauses filter by the organisation of the recipient. The allocator never gives out another customer's domain, and a
  pool domain has no organisation, so it pauses nobody (*run*). One customer can't pause another's work.
- **One person's data.** Alone it can't pause a sequence that has no earlier stops (*run*); after earlier stops it can, see finding 1.
- **Twice, lost, wrong date.** After a refused domain, the claim, the unit and the reservation are given back, and the person is sent the email once after a resume (*run*).
  A cold recipient waits up to 30 minutes, an outreach recipient is due at once; the others keep their dates (*read*). People stopped for their data stay stopped
  after a resume, also when the data is corrected. That was so before.
- **Reservation of a test send.** Given back at most once: the two places exclude each other, and there is no second try. Kept when the email was sent or may have been
  (*run*). An error after the send, such as in the audit log, doesn't reach it (*read*).
- **Other sequences on the refused domain.** Each is paused at its own first refusal, so one request for each (*read*). That is enough to keep the tick free.
- **Outreach calls.** A paused outreach sequence also stops its calls, as with every other pause (*read*).
- **Cost.** One query for each person stopped for their own data, never for a normal send. `[sequenceId, status]` narrows it to the sequence, but its rows are then sorted by date
  (*read*). Fine at this frequency; the limit in finding 1 makes it smaller. No index needed.
- **Parallel jobs.** Only the job that changes RUNNING to PAUSED writes the audit row. Stops at the same moment may pause one person later or sooner; emails already
  on their way are finished normally (*read*).

## Checks
All 2,434 tests of the service pass, and it typechecks. One of six deliberate errors was caught; the other five are finding 4. Not tested: Resend's real answer for a refused
domain; check status and name once before go-live. No off-limits files, schema or dependencies are changed.

## Summary
The change does what it says and weakens no protection: opt-outs, quota, spend cap and claims are untouched, and customers stay separate. The one thing to repair before cold
email is switched on is the count of spam-check stops, which should start again after each pause, so that one person's data can't stop a corrected sequence.

## After the review (main session)
1. Fixed: counted from the sequence's last change, so a resume starts again. 2. and 3. Filed as CAL-227, with a look at Resend's real answer for a refused domain. 4. Fixed.
