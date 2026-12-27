# CAL-148 security review: operator changes to sender domains and mailboxes are audited

Branch `cal-148-operator-audit`, commit 8135087 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged.

*Run* means the tests, also in a temporary copy with single lines broken. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, new: no test holds acceptance criterion 4
`services/notification-service/src/__tests__/domainStatus.test.ts:706`. The code is right (*read*), but all 347 tests still passed when the row for adding, changing or deleting a mailbox was written outside its transaction, and when a failed row made a domain change fail (*run*). The transaction in this test file doesn't roll back either (`:81`).
*Fix:* let it roll back, and add a failed audit write for each mailbox route and for a domain's settings.

### 2. Low, new: a customer can see that we changed our note on their domain
`services/notification-service/src/routes/coldEmailAdmin.ts:253`. For a customer's own domain the row appears in their audit log with `notes: "changed"`. The text isn't in it, but the customer routes leave the field out on purpose (*read*).
*Fix:* leave `notes` out of the row of a domain that belongs to a customer.

## Answers
- **Coverage.** Adding a domain, changing its settings or status, and adding, changing or deleting a mailbox each leave a row. The verify route leaves one when the status changes; new DNS results or a new check time alone leave none (*read*).
- **Content.** Domain name, numbers, dates and field names. No mailbox address, name, signature, note text or secret (*read*, partly *run*).
- **Customers.** They see rows about their own domains and mailboxes only. Pool rows name no organisation, so the customer's audit log never returns them (*read*).
- **Hold (CAL-151).** It looks only at the pause and resume rows, so the new ones can't hide a pause (*read*).
- **Failed audit write.** A mailbox change and its row are in one transaction. A domain change stays saved, and the failure is logged (*read*; the domain settings also *run*).
- **Customer paths.** `patchOwnSender` is unchanged. A customer's `deleteSender` does the same as before and writes no operator row (*read*, *run*).
- **Opted-out half.** The plan is right: `outreachOrchestratorWorker.ts:348` stops such a person as `UNSUBSCRIBED` (CAL-169) (*read*).
- **Tests.** Criteria 1 to 3 are covered, except old and new dates. Criterion 4: finding 1.

## Checks
`domainStatus.test.ts` (347) and `domainRelease.test.ts` (30) pass, and notification-service typechecks (*run*). No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
Operator changes to sender domains and mailboxes now leave a record without personal details, and customers can't see anything about the shared pool. Two small notes remain: tests for a failed record, and a customer can see that an internal note changed, though not what it says. The record still names no person, as the plan says.

## After the review (main session)
- A customer's own domain: a changed internal note no longer appears in the audit row.
- Tests for criterion 4, with a fake database that takes a failed transaction back, and for old and new dates.
- A new pool domain that can't be stored is taken back at Resend, as for customers.
- The reviewer hasn't rechecked these fixes.
