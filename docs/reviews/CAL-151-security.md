# CAL-151 security review: a mailbox that an operator paused

Branch `cal-151-paused-mailbox`, commit 978b11b against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while cold email is off. Fix finding 1 before it is switched on.

*Run* means the tests, or changes tried on a temporary copy. *Read* means by reading only. No vendor and no database was used, so real row locks weren't run.
Paths are in `services/notification-service/src/`.

## Findings

### 1. Low: the delete checks the pause outside its lock
`routes/coldEmailDomains.ts:284-285`. *Read:* if an operator's pause is saved between the check and the delete, an unused mailbox is still deleted, and its address can be added again as active. The window is very short.
*Fix:* for the customer's delete, check in the transaction of `deleteUnusedSender` (`lib/senderPool.ts:234`), after its row lock.

### 2. Low: two operator changes with the same time have no fixed order
`lib/senderHold.ts:25`. *Run:* with a pause and a resume in the same millisecond, the test database returns the older one. PostgreSQL promises no order either (*read*). A pause could be missed, or a resumed mailbox stay held.
Two operator changes that close are unlikely, and customers can't write these rows. *Fix:* `orderBy: [{ createdAt: "desc" }, { id: "desc" }]`; ids made by one process normally rise.

### 3. Low: earlier pauses aren't known
`lib/senderHold.ts:28`. *Read:* a mailbox that an operator paused before this change has no row, so the customer can switch it on. Who paused it wasn't stored, so it can't be filled in.
*Fix:* no code. If there are any, an operator pauses them once more; that writes the row (*run*).

### 4. Low: the tests don't prove the lock or the shared transaction
`__tests__/domainStatus.test.ts:1605-1651`. *Run:* all 339 tests of the file still pass without the lock, and also with the audit row written outside the transaction. The test's `$transaction` doesn't roll back.
*Fix:* one test that the lock comes before the read and the write, and one that a failed audit write leaves the status unchanged.

## Answers
- **Other ways to send.** The address is unique, and a customer can't delete the held mailbox or move it. They can still add another address on their own domain: to stop the customer, suspend the domain (*read*).
- **Two pauses in a row.** Still held (*read*). A pause by the customer doesn't lift it (*run*).
- **Customer and operator at once.** Both take the row lock before they read, so the operator's pause wins in either order (*read*).
- **Tenants.** The customer's routes still find the mailbox through the organisation in the verified token. The audit row takes it from the stored domain (*read*).
- **Audit rows.** No code deletes or changes them, and no customer input sets an action name (*read*). Someone with direct database access could; so could a later clean-up of old audit rows, which must keep these.
- **Lock order.** These transactions lock only the mailbox row, and the audit table has no foreign key, so they add no deadlock with sends (*read*). An email whose mailbox was already chosen can still go out just after the pause; older, accepted.
- **Audit write fails.** The error leaves the transaction, so the pause is rolled back too, and the operator gets an error instead of a false success (*read*). Database errors no longer look like a 404.

## Checks
All 2,485 tests of the service pass, and it typechecks. No off-limits file, migration, dependency, secret or personal data in the diff.

## Summary for the human
A customer can no longer switch on or delete a mailbox that Callora paused, apart from a very short moment during a delete. The other notes are small: a fixed order for simultaneous changes, stronger tests,
and pausing once more any mailbox that was paused before this change.

## After the review (main session)
1., 2. and 4. Fixed, with tests. 3. Nothing to do: cold email was never switched on, so no mailbox has been paused.
