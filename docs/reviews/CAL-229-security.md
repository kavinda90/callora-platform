# CAL-229 security review: changes of call limits and plans are audited

Branch `cal-229-limits-audit`, commit 533a57e against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the service's tests and typecheck, and both routes on a temporary local PostgreSQL. *Read* means by reading only. No vendor was used.

## Findings

### 1. Medium, older than this branch: other platform changes can lose their audit row
`services/platform-service/src/lib/audit.ts:28-33`: `writeAudit` only logs a failure, after the change is already saved. If that insert fails, or the process stops in between, the change stays without a record (CLAUDE.md rule 7). *Read.* Used by:
- **Database changes:** `spendCap.ts:69`, `quotaCredit.ts:73`, `organizations.ts:62` and `:103`, `risk.ts:87`, `secrets.ts:112` and `:135`.
- **Login as a customer:** `impersonate.ts:80`. The token is handed out even if the row fails, though the comment says it is always written.
- **Actions outside the database:** `numbers.ts:60` and `:87`, `dlq.ts:96` and `:127`, `provisioning.ts:71`, `emails.ts:115`.

*Fix:* for the first group, the same transaction with `writeAuditOrThrow` as here; for the login, `writeAuditOrThrow` before the answer. The last group can't share a transaction: write a row before the action. A follow-up is enough.

### 2. Low: the limits row holds only the new values
`services/platform-service/src/routes/unitEconomics.ts:136`. The row says `{"callConcurrency":7}`, not what it was. After "Clear" it says only `{"clearThrottle":true}`, and the reason and end of the throttle are gone (*run*).
*Fix:* read the row first in the transaction and store `{ before, after }`, as for plans.

### 3. Low: "before" can be wrong when a plan is changed twice at once
`services/platform-service/src/routes/plans.ts:38`. Of four changes at the same time, three rows gave the same "before" (*run*). Every change had its row and "after" was right.
*Fix:* take `pg_advisory_xact_lock` on the tier first, or leave it: few people change plans.

### 4. Low, older: the email limit has no effect
`services/platform-service/src/routes/unitEconomics.ts:110` saves `emailConcurrency`, but no service reads it (*read*, by search). An operator who lowers it to slow a customer's email changes nothing, and the audit row suggests otherwise.
*Fix:* apply it in the cold-email worker, or remove the field from the page.

## Answers
- **Who can call them.** Without a login 401. A platform user who isn't super-admin can change limits, as intended, and gets 403 for plans (*run*). The action sends the platform cookie's token, and without one goes to the login page (*read*).
- **Unchecked input.** The action passes its arguments on, but the route checks them again and drops unknown fields. The ID is encoded, and `apiUrl` refuses paths outside the API (*read*). An unknown organisation gives 404, nothing to change 400 (*run*).
- **Errors in the transaction.** With the audit table missing, both routes answered 500 at once through the real guard, and limit and price stayed as they were (*run*). A Stripe price already used by another plan also gives a plain 500.
- **What the rows hold.** Who, which customer or plan, and the values. No secret or personal data.
- **No audit row at all.** None found among the changes an operator can make. The internal rate-limit counter writes none, and needs none.

## Checks
All 93 platform-service tests pass and it typechecks (*run*). The frontend wasn't typechecked, because its packages aren't installed in this worktree; CI must do it. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
The change is safe to merge. Limits and plans can no longer change without a record, and the limits page now uses the platform login. The main thing left is older: spend caps, credits, customer status and plan, vendor keys and logging in as a customer still use the audit write that can be lost, and deserve a follow-up.

## After the review (main session)
1. The login as a customer is fixed here, with a test; the rest is CAL-233. 2. Fixed. 3. Left: every change has its row and its new values. 4. CAL-234.
Also fixed, with a test: the failed-jobs page acts only on the queues it lists, and only on failed jobs.
