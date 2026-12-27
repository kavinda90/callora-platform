# CAL-149 and CAL-150 security review: one customer and the shared pool

Branch `cal-149-pool-domain`, commit 95d4981 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged while cold email is off. Fix findings 1 and 2 before it is switched on.

*Run* means the tests, changes tried on a temporary copy, or the changed files against a local PostgreSQL 16. *Read* means by reading only.
No vendor was used. Paths are in `services/notification-service/src/`.

## Findings

### 1. Medium: the count is lost when sent emails are removed with their step
`routes/coldEmailSequences.ts:257`, `lib/poolUse.ts:25-26`. *Run* at database level: the sent rows go with a deleted sequence step, so the count falls back and the limit no longer holds.
Later events for those emails find no row either (*read*). Outreach isn't affected: its helper steps stay (*read*). The delete is older than this change, but the count now depends on the rows.
*Fix:* refuse to delete a step that has sent email, as for mailboxes (skipped rows don't count), or keep the rows with a migration. The first narrows CAL-147, so it is a choice.

### 2. Medium: the count ends after 30 days, but the domain's score doesn't recover by itself
`lib/poolUse.ts:12`, `workers/coldWarmupWorker.ts:260`. *Run:* one customer takes at most 38 points in one window (100 to 62), but in the next window the same customer can bring the domain below 50.
The score only rises, by 1 a day, when Postmaster reports "ok"; without data it stays (*read*).
*Fix:* also give pool domains points back on days without Postmaster data, 2 a day, and correct the comment at `lib/poolUse.ts:4-5`.

### 3. Low: a mailbox can still be deleted while its first email is being written
`lib/senderPool.ts:234`. *Run:* the delete waits for the send's transaction, then goes through, and the send loses its mailbox. The window is one short transaction.
*Fix:* in one transaction, lock the mailbox with a tagged `$queryRaw` `SELECT ... FOR UPDATE`, then run the same `deleteMany`.

### 4. Low: the tests miss the lock and both workers
`__tests__/domainStatus.test.ts:1479-1540`. *Run:* 605 tests in five files still pass without the row lock (`lib/coldSendEvents.ts:165`), and without the pause in
`workers/coldSendWorker.ts:337` or `workers/coldSendAdhoc.ts:234`. *Fix:* one test per worker that the sequence is PAUSED with `WORK_PAUSED_POOL_CLOSED`, and one that the lock is written before the count.

## Answers
- **Events together.** `decrement: 0` does issue an UPDATE and takes the row lock (*run*). 15 complaints at once from 15 sequences took 30 points off one domain, and 10 off each of three. No deadlock.
  Several domains don't see each other's open transactions, but each stays within its own limit.
- **Other paths.** Google's spam rate can still put a pool domain into cooldown (`workers/coldWarmupWorker.ts:244`, *read*). It is per domain and names no customer; older, accepted.
- **Outreach** emails are stored as the same rows and count too (*read*).
- **Other customers.** The count and both pauses use the organisation of the stored row, never input. One customer's events don't close the pool to another (*run*). Two customers together can still stop a domain.
- **Lock order.** Unchanged: send, recipient, sequence, domain (*read*).
- **Cost.** No index fits exactly; the one on organisation is used. Both counts together: about 30 ms for a customer with 8,000 sent emails, 120 ms with 200,000 (*run*). Enough for now.
- **Stuck or paused wrongly.** None found (*read*). An own mailbox at its cap or in cooldown is waited for. After a pause the people keep their dates, and the customer has to resume by hand.
  An outreach pause also stops its call steps, as the other pauses do.
- **Test helpers.** `none` and the new relations behave like Prisma for these queries (*read*). `fakePrisma.ts` has no `count`, so a test with a pool domain there would fail loudly, not pass wrongly.

## Checks
All 2,473 tests of the service pass, also those of the six other services that use the helpers, and it typechecks. No off-limits file, migration, dependency, secret or personal data in the diff.

## Summary for the human
Within 30 days, one customer can no longer stop a shared domain through bounces and complaints, also when events arrive together. Two gaps are left: the count can be lost with a deleted step,
and the domain's score doesn't recover while the customer's count does. Neither matters while cold email is off; fix both before it is switched on.

## After the review (main session)
1. Fixed: a step that has sent email can't be deleted (409 `step_has_sent`); the page says so.
2. Fixed: a pool domain gets 2 points back a day, also without Postmaster data, unless Postmaster reports a problem.
3. Fixed for mailboxes and steps, with a row lock.
4. Fixed: tests for the lock and both pauses.
