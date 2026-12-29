# CAL-274 security review: audit rows for sandbox mode and the blacklist

**Verdict: PASS WITH NOTES.** It can be merged. All findings are low.

Branch `cal-274-audit-rows`, commit 5697972, reviewed 2026-12-28 against `origin/main`.
All tests of calling-, campaign- and lead-service pass, and the three typecheck.
No server, database or `.env` file was used. The transaction was checked with the real Prisma client and a replaced engine, so PostgreSQL's own rollback was not run.

## What was checked

| Question | Result |
|---|---|
| Is `impersonatedBy` in `req.user`? | Yes, in all three. `checkTenantSession` returns every claim of the verified token (`shared/src/auth/index.ts`), and `requireAuth.ts` passes it on. The operator's token has it (`services/platform-service/src/routes/impersonate.ts:74`) |
| Can a customer forge or hide it? | No. It comes only from the signed token, never from the body, query or headers. The normal login never sets it. No route gives an operator a new token without it |
| Tenant scoping | Correct. The update uses the session's `organizationId`; the delete now has it in its own `where` too. Another organisation's entry gives 404 and no change |
| Together or not at all? | Yes. Both pairs reach the engine as one transaction, also through the soft-delete extension, which only changes reads. The blacklist delete is a real delete, as before |
| Two requests delete the same entry | One succeeds. The other gets 404, or in a race an error that undoes its audit row too, so there is one row per removal (finding 3) |
| Phone number or operator id in rows a customer sees | Neither. Customers read these rows in `services/auth-service/src/routes/auditLog.ts`, `metadata` included: it holds `enabled` and `byOperator` only. The operator's sign-in row has no `targetOrganizationId`, so customers don't get it |
| Secrets or private data | None. The number in the tests is invented. No off-limits file is changed |

## Findings

### 1. Low: no test notices if the change and its row are separated
`services/campaign-service/src/__tests__/adminOnly.test.ts:57`, `services/lead-service/src/__tests__/adminOnly.test.ts:57`

In a copy, I replaced `$transaction` with `Promise.all` in both routes: all tests still passed. Recording a fixed `enabled: true` was not noticed either. A later edit could let someone go live without a record.
The tests do notice a missing `byOperator`.
*Fix:* let `auditLog.create` fail once and expect 500 and no change. The fake database must first undo a list of steps (`tests/_helpers/fake-org-db.ts`, `$transaction`); today it undoes only callbacks. Also check `enabled`.

### 2. Low: two operators at the same time can't be told apart
`services/calling-service/src/lib/audit.ts:24`

The row says that it was an operator; who it was must be read from the sign-in rows. If two operators signed in to the same organisation within 15 minutes, both fit.
*Fix:* keep the operator's id where customers can't read it, for example in `target`, which the customer's route doesn't select. Correct the comment if this stays.

### 3. Low, not from this branch: the loser of a race gets a 500
`services/lead-service/src/routes/blacklist.ts:114`

If both requests find the entry before one deletes it, the other answers 500 and reports a server error. Nothing wrong is saved.
*Fix:* answer 404 for Prisma's `P2025`.

### 4. Low, not from this branch: removals in calling-service can still go unrecorded
`services/calling-service/src/routes/compliance.ts:74`, `services/calling-service/src/routes/compliance.ts:249`

The do-not-call and suppression entries are deleted first, and a failed audit write is only logged. The entry is then gone without a record.
*Fix:* the same transaction as here.

### 5. Low, not from this branch: other rows don't mark operators
`services/auth-service/src/lib/audit.ts:25`, `services/crm-service/src/lib/audit.ts:26`, `services/campaign-service/src/routes/settings.ts:229`

An operator's changes there, such as the business profile or a team member's role, still look like the customer's.
*Fix:* `byOperator` there too.

### 6. Low: the customer's page doesn't show the new details
`frontend/src/app/(dashboard)/settings/audit-log/page.tsx:117`

The page shows only `metadata.diff`. The customer sees that sandbox mode changed, but not whether it went on or off, nor that an operator did it. The API does return both.
*Fix:* show `enabled` and `byOperator`.

## Summary for the human

Going live and removing a blacklist entry now always leave a record of who did it, and the record says when it was one of our operators. A customer can't fake or hide that, and sees neither the phone number nor which operator it was.
Nothing blocks the merge. The most useful follow-up is finding 4: the do-not-call list deserves the same guarantee as the blacklist. Finding 1 would keep this fix from being lost later.

## After the review (main session)

Not rechecked by the reviewer.

- **Finding 4:** fixed. The do-not-call and suppression removals are saved together with their rows.
- **Finding 1:** the test now checks `enabled`. The rest, and findings 2, 3, 5 and 6, are CAL-276.
