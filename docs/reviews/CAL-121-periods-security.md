# CAL-121 security review: the periods, and data access for blocked customers (part 2c)

Branch `cal-121c-periods`, commit d521b70 (tests run on the merge 44f5c20), against `cal-121b-vendor-copies`. Reviewer: security-reviewer, 2026-12-29.

**Verdict:** PASS WITH NOTES. I found no way for the daily job to delete a record of a customer who is still there, whose first deletion was only asked for, or whose deletion was called off. No opt-out loses its number. The privacy routes let in only admins of the organisation itself. Fix findings 1 and 2 before merging: a failure for one customer stops the job for all, including the second erase, and the page promises that invoices are deleted. Finding 3 is a small fix that belongs with them.

*Run* means executed here, with the fake database, in a copy outside the repository. *Read* means by reading only. The four related test files pass (268 tests, *run*). The full suites and the real-database check were run by the author; that check does not call `eraseExpired`. No request was made to Stripe or Vapi.

## Findings

### 1. Medium: one failure stops the periods for everyone, and the second erase
`services/crm-service/src/services/retention.ts:32-64`, `workers/index.ts:34`. The loop doesn't catch errors, and the job runs `eraseExpired` before `eraseRecentlyDeleted`. With two deleted customers and one failed statement for the first, the second kept its expired email log (*run*). The error also ends the job before the second erase, which catches data written after a deletion (CAL-106) (*read*). The queue tries three times a day. If the failure lasts, neither part works for later customers.

*Fix:* catch per organisation, count the failures and throw at the end, as `eraseRecentlyDeleted` does. Run the second erase first, and run both even if one fails. Test both.

### 2. Medium: the page says that invoices are deleted after 7 years
`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:47-49` and `:209-212`. "The rest is deleted: ... billing records ... after 7 years" covers "Invoices, billing and usage records" in the list above it. Nothing deletes the invoices or the customer at Stripe, and the plan says that they stay. In our database, the subscription, credit balance, spend limit, number and provisioning rows also have no end. The customer reads this just before a step that can't be undone.

*Fix:* say that invoices stay at our payment provider, and name what is deleted here: payments, usage and overdue records. File a backlog item for the Stripe customer and the remaining rows.

### 3. Low: a new request can count as an old, finished deletion
`retention.ts:23-35`. The job asks for a mark and any `GDPR_DELETE` row, but doesn't check that they belong together. If a finished deletion was called off, the old row stays. A later request sets the mark again, and if it stops at Stripe, nothing should be erased yet. The job, however, goes by the old row's date: with a row from 2027 and a mark from 2030, the old email log was deleted (*run*). This is rare: after a finished deletion nobody can sign in, so an operator would have to clear the mark and also restore an account by hand. But it can't be undone.

`eraseLateRows`, `erase` and `deletedCalls.ts` make the same assumption (*read*). `erase` then answers with the old deletion's result, and writes no new record.

*Fix:* only count a row with `createdAt` at or after `gdprDeletedAt`, in all four places.

### 4. Low: what is written long after the deletion never goes
`retention.ts:60-63`. The `GDPR_DELETE` row goes 40 days after the 7 years, and without it nobody comes back. An audit row or payment dated more than 40 days after the deletion isn't 7 years old by then, so it stays forever. An audit row from 12 weeks after the deletion was still there years later (*run*). Such rows exist: a late top-up (`billing-service/src/lib/credits.ts:120`), a removed sending domain, an operator's email.

*Fix:* delete the `GDPR_DELETE` row only when the organisation has no other row left in the four tables.

### 5. Low: the tests miss several changes to the filters
`services/crm-service/src/__tests__/retention.test.ts`. I changed one thing at a time (*run*).

| Change | Noticed |
|---|---|
| Without the mark, the action, the opt-out condition, or the organisation for the email log | yes |
| Without `action: { not: "GDPR_DELETE" }` | no |
| Without the 40 days | no |
| Payments after 5 years instead of 7 | no |
| Usage after 1 year instead of 7 | no |
| The normal client instead of the raw one | no |

The first two pass because the test for 7 years runs on the exact day, when the record isn't "older than" yet. The next two pass because nothing checks payments after year 1 or usage before year 7. For the last, both clients are the same object in the test. Today the normal client would make no difference, because it filters only reads.

*Fix:* check all tables one day before and one day after each limit, and that `deletion` is still there at 7 years and 1 day. Call `eraseExpired` in `tests/integration/org-deletion.check.mjs` with a later date.

### 6. Low: a failed export shows no message on the blocked screen
`frontend/src/app/(dashboard)/blocked-screen.tsx:75-82`, `settings/data/export/route.ts:29,32`. A failure leads to `/settings/data?export=failed`. The layout shows the blocked screen again, with "Download or delete your data" folded up and the message inside it. The admin sees a page that did nothing. Only one export runs at a time for all customers, so this will happen (*read*).

*Fix:* open the section when the address has `export=failed`.

### 7. Low: two texts are wrong for an admin
- `blocked-screen.tsx:66-68`: if the status can't be read (too many requests, or a service that is down), `dataOf` is empty and an admin reads "Only an admin can export or delete". Say "Reload the page to export or delete" when the state is `busy` or `unavailable`.
- `closed-screen.tsx:42-44`: the admin of a cancelled account reads "ask an admin of your organisation".

### 8. Low: nothing says what happens to unpaid invoices
`data-page-client.tsx:176-195`. An overdue customer can now delete. The subscription is cancelled and the cards are removed; open invoices stay open at Stripe, and our reminders stop. The page doesn't say that the amount is still owed, and nobody at Callora is told (*read*).

*Fix:* add a sentence for overdue customers, and decide whether an operator should get a notice.

### 9. Note: a suspended customer can remove the evidence
D-033 allows it, so this isn't a fault. A customer suspended for abuse can download all leads and transcripts, and then erase the campaigns, emails, transcripts and the calls at Vapi. What stays: the audit log, opt-outs, consent, the time and outcome of calls, and the email log for 12 months. Their email address is free again, so they can register once more. There is no way to hold a deletion back during a complaint or a legal claim. Ask the lawyer whether one is needed.

### 10. Note: one day early around 29 February
`retention.ts:15-19`. On 29 February, "12 months ago" becomes 1 March, so rows from 1 March go up to a day early (*run*). Harmless, unless the lawyer names a strict minimum.

## Checked without a finding

- **Who is affected.** Every delete and update names the organisation, whose id comes from a `GDPR_DELETE` row. Only `orgDeletion.ts` writes that action, in the same transaction as the erase. A first deletion that was only asked for has no such row.
- **Opt-outs.** Leads marked do-not-call keep their number. The blacklist, both do-not-call lists and the email suppressions aren't touched. Without consent a lead can't be called. A complaint about an email whose log is gone blocks the address for everyone, which is the safe side.
- **Order.** The second erase looks back 30 days and the Vapi job needs the row for a few days, so losing it after 7 years harms neither.
- **Raw client.** Soft-deleted leads are included.
- **Lock time.** BullMQ renews the lock while the job runs, and the job only waits for the database. A second run at the same time would do no harm.
- **Who gets in.** Only a role of ADMIN that matches the user's row. Members and viewers get 402, removed users and old logins 401. The gateway doesn't check the status, so requests arrive. No other route uses this check, and a test guards that.
- **Impersonation.** Deleting is still refused. An operator can now also export for a blocked customer; it is recorded as theirs.
- **Unverified email.** These routes never checked it, and still don't. The caller reaches only their own organisation.
- **Export.** The same fields as before: no keys, no costs to Callora. The invoice links open without a login, but belong to the customer.
- **Deletion per status.** Overdue, suspended and cancelled all pass the same steps. A subscription that is already cancelled counts as done.
- **Screens.** The blocked and cancelled screens replace the page without a redirect, so there is no loop. Members don't see the controls. Ended trials get them too.
- **Off-limits files.** None changed. No migration.

## Summary

The job that deletes records at the end of their period is limited to customers whose data has been erased, and it leaves opt-outs alone. Blocked customers' admins, and nobody else, can now download and delete their data, as decided in D-033. Before merging, one failing customer must not stop the job for the others, and the page must not promise that invoices at Stripe are deleted. The first periods end 12 months after the first deletion, so no data is at risk today. The lawyer should confirm the periods, and say whether a deletion must be held back when a customer is suspended for abuse.

## After the review (main session)

Not rechecked by the reviewer.

- 1: caught per customer; both parts of the job run even if one fails.
- 2: page text corrected; the open periods are CAL-292.
- 3: only a record at or after the mark counts, in all four places.
- 4: the record goes only once nothing else is left.
- 5: each limit is tested a day before and after, with a separate normal client; the real-database check runs the job.
- 6 and 7: the section opens after a failed download; both texts corrected.
- 8: the page says that unpaid invoices stay owed; a notice to an operator is CAL-292. 9: CAL-292. 10: left as it is.
