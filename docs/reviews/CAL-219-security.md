# CAL-219 security review: a person's first email counts as the first

Branch `cal-219-first-email`, commit 9cdd3fe against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Nothing blocks the merge.

*Run* means the tests, or changes tried on a temporary copy with the fake database. *Read* means by reading only. No database or vendor was used.

## Findings

### 1. Low: deleting a step that was already sent makes the next email "first" again
`services/notification-service/src/lib/firstEmail.ts:9`. The database deletes a step's `ColdSend` rows with the step (`ColdSend_stepId_fkey`, *read*). With those rows
gone, someone who got that email is treated as new (*run*, rows removed by hand). The error is on the careful side: no pixel, the stricter link rule. Opens of that
email aren't counted. Before this change such an email was rightly not a first one. Outreach isn't affected: its shadow steps stay.
*Fix:* in `coldSendWorker.ts:367`, `recipient.threadId === null && (await isFirstEmail(...))`. `threadId` is set when an email went out and survives the deletion.

### 2. Low, older than this change: a skipped row breaks reply threading
`services/notification-service/src/workers/coldSendWorker.ts:415-419`. *Run:* step 0 is skipped once (for example over quota) and sent later. The oldest row is then
the skipped one, without a provider id, so step 1 goes out as a new thread.
*Fix:* add `providerMessageId: { not: null }` to that `where`.

### 3. Low: the tests miss three cases
`services/notification-service/src/__tests__/emailClaim.test.ts:997-1032`. *Run:* all 115 tests still pass when `organizationId` is removed from the query, and when
QUEUED, UNKNOWN and BOUNCED no longer count. *Read:* no test has a second outreach email that must not be first.
*Fix:* add rows for those statuses and for another organisation, and a second outreach email.

### 4. Low: the editor's spam preview still goes by position
`frontend/src/app/(dashboard)/cold-email/sequences/[id]/StepsEditor.tsx:81`. *Read:* a later step is previewed without the first-email link rule (10 points), so a step
close to the limit can pass there and be stopped when it is somebody's first email. That can pause the sequence. Rare.
*Fix:* none needed now; accept it.

## Answers
- **Tenant scope.** Holds (*read*). Both callers pass the organisation of a recipient they have already checked, and the query filters on it too.
- **Statuses.** Right. SKIPPED and FAILED certainly didn't go out. QUEUED and UNKNOWN may have, and BOUNCED and COMPLAINED did, so they count.
- **Cost.** One row, one column, served by the index on `recipientId, createdAt` (*read*). It runs once per email that is about to be sent.
- **Shadow recipients.** One per outreach sequence and address, so earlier outreach emails are found (*read*).
- **Repeated steps.** A refusal that is tried again deletes its row, a final one is FAILED: the repeat is still a first email (*read*). The check runs before the new
  row is written, so an email never counts itself.
- **Other uses of the number.** In the two workers, none for "first". The step routes use it only for default waiting days and threading (*read*).

## Checks
All 115 tests of the file pass and the service typechecks. Going back to the step's number in either worker makes tests fail. Suppression, unread replies, quota, spend
cap and claims are unchanged. No off-limits file, migration, dependency, secret or personal data in the diff. Temporary files were removed.

## Summary for the human
The change does what it says: the first email somebody gets is treated as the first, whatever its number, and customers stay separated. It can be merged. In one rare
case, after deleting a step that was already sent, a later email is treated too carefully; one added condition fixes that.

## After the review (main session)
1., 2. and 3. Fixed. 4. Accepted: the send itself always checks with the right rules.
