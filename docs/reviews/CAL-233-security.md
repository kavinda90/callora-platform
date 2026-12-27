# CAL-233 security review: operator changes are saved with their audit row

Branch `cal-233-audit-first`, commit b068778 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the service's tests, also in a temporary copy with single lines broken. *Read* means by reading only. No real database or vendor was used, so locks and rollback on PostgreSQL are *read*.

## Findings

### 1. Low: a row can say "failed" when we don't know
`services/platform-service/src/routes/emails.ts:115-123`: if the connection breaks after the request was sent, the row gets `ok: false, upstreamStatus: 502`, though the email may have gone out. `dlq.ts` does the same when `retry()` or `remove()` throws. `lib/audit.ts` promises that an unknown end leaves the row without an outcome, as `numbers.ts` and `provisioning.ts` do. An operator could trust the row and send again. *Read.*
*Fix:* don't call `ended` in those `catch` blocks.

### 2. Low: three things the tests don't notice
Each of these was broken in the copy, and all 111 tests still passed (*run*):
- the row lock in `quotaCredit.ts:60` (`update: {}` instead of adding 0);
- the audit row written outside the transaction (`prisma` instead of `tx`, tried in `quotaCredit.ts` and `spendCap.ts`);
- `clearSecretsCache()` removed from both routes in `secrets.ts`.

The code is right today, but a later edit could undo it unseen.
*Fix:* check that the first write to the usage row holds `increment: 0`, that the row is written through the transaction's client, and that the cache is cleared after a success and not after a failure.

## Answers
- **A change without a row.** None left in platform-service's operator routes. If the row fails, the seven database changes are undone and the six outside actions don't start (*run*). If only the outcome can't be saved, the first row stays.
- **`orgStatus.ts`.** The order is unchanged: subscription, organisation, then the audit row, which locks nothing else. Refusals return before any real change and write no row (*read*). Removing the subscription lock fails a test (*run*).
- **Secrets and private text.** Rows for keys hold only the key's name (*run*). Outcomes hold a status, `ok` and an id, never the other service's answer. The new log line holds only the error's name and code.
- **Errors.** Everything that can throw is awaited in the handler, so the production guard answers 500 with a fixed text (*read*). The tests run without the guard and don't check that answer.
- **Secrets cache.** Cleared only after the change is saved. After a failed change the old value is still the right one (*read*).
- **Access rights.** Unchanged: platform login everywhere, super-admin for keys (*read*).
- **Usage credit.** Adding 0 locks the row and returns the current value. Usage is recorded with one atomic update, so it waits and is added afterwards; two credits also wait for each other (*read*).

## Checks
All 111 platform-service tests pass and it typechecks (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Older than this branch
- **Medium:** `services/platform-service/src/risk/anomalyWorker.ts:149` suspends an organisation first and only logs a lost row. That row also holds the earlier status, which lifting the suspension needs; without it and without a subscription, the organisation comes back as TRIAL. *Read.* Fix: one transaction with `writeAuditOrThrow`.
- **Low:** `services/platform-service/src/routes/platform-auth.ts:45`: a platform login still succeeds if its row can't be saved. *Read.* Fix: `writeAuditOrThrow` before the answer, or accept it so that operators can still log in.
- **Low:** some routes return the text of an internal error to the operator (`dlq.ts`, `emails.ts`, `provisioning.ts`). *Read.* Fix: a fixed text.
- Rows for changes to cold-email domains and senders, in notification-service, are part of CAL-148.

## Summary for the human
The change does what it promises: an operator's change in platform-service is saved with its record or not at all, and nothing outside the database starts without one. Both notes are small: a few records can say "failed" where "unknown" is right, and three safeguards need a test. The automatic suspension still has the old weakness and deserves a follow-up.

## After the review (main session)
1. Fixed, with a test. 2. Tests added for all three.
Older points: the automatic suspension is now saved together with its row, and one that fails is tried again by the next scan. Internal error texts no longer reach the operator. A platform login stays possible without its row, so that an operator can still get in when something is wrong.
