# CAL-121 security review: deleting a customer erases the rest (part 2a)

Branch `cal-121-erase-everything`, commit c35c6a9 against `origin/main`. Reviewer: security-reviewer, 2026-12-29.

**Verdict:** PASS WITH NOTES. Every statement is limited to the one organisation. Fix findings 1 and 2 before merging: one statement erases nothing, and an opt-out in a reply that nobody has read is lost.

*Run* means executed here. *Read* means by reading only. The database check was run by the author, not by me.

## Findings

### 1. Medium: the markers of unread replies are not erased
`services/crm-service/src/services/orgDeletion.ts:283` looks for `inbound.unread:<organisation>:` at the start of `id`. notification-service stores that text in `type`; the `id` is `unread:<reply>` (`services/notification-service/src/lib/unreadReply.ts:17-26`). The statement never matches (*run*, with ids built in the same way). The rows stay for good, with the organisation's id and a hash of the person's address. The plan lists them as erased. The check doesn't notice, because it has no such row.
*Fix:* filter on `type`, together with finding 2, and add such a row for both organisations to the check.

### 2. Medium: a reply that wasn't read yet is erased with its opt-out
`orgDeletion.ts:246-263` copies only people who are already marked as unsubscribed, and line 276 then deletes the replies. Three kinds are lost without a trace (*read*):
- a stored reply that is still waiting to be judged;
- one that was closed unread because the organisation was already marked (`services/notification-service/src/workers/coldReplyWorker.ts:146-149`), for example while the cancellation at Stripe was failing;
- one whose text couldn't be fetched: only the marker of finding 1 is left.

The deleted organisation sends nothing more, so nobody gets an email because of this. What is lost is the record of the request, which D-033 keeps without limit.
*Fix:* also copy the recipient's address where a `ColdReply` has no `classifiedAt` or is classified `UNSUBSCRIBE`, and the recipients whose marker is still open. Blocking too many is harmless here. Do it before anything is deleted.

### 3. Medium: erasing cold email reads the whole table of sent emails once per step
`orgDeletion.ts:279`. Deleting a sequence deletes its steps, and for each step PostgreSQL looks for `ColdSend` rows with that `stepId`. That column has no index (`schema.prisma`, and the only migration that creates indexes on the table), so each step is a full read of all customers' sends, also when this customer's are gone already. With millions of rows and hundreds of steps the erase passes its 240 seconds. It then rolls back on every try, and the customer can't be deleted without an operator. *Read, not measured.* No problem today, with cold email off.
*Fix:* a migration with an index on `ColdSend.stepId`, before cold email is switched on. `EmailCampaignList.listId` has the same gap, on a small table.

### 4. Low: the page doesn't say that our email provider keeps copies
`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx:56-60`. The page now says that marketing, cold email and replies are erased, and names only the calling provider and backups as holding copies. Emails that were sent, and replies that came in, also went through Resend. Neither the page nor part 2b of the plan mentions it.
*Fix:* add "Copies of emails held by our email provider", and add Resend to part 2b with its retention period. The message ids are erased now, so if copies are ever to be deleted one by one, the ids must be read first.

### 5. Low: some personal data is left without being listed
- `ColdEmailVerification` holds the addresses that were checked for cold email. It has no organisation, and no code deletes expired rows (`services/notification-service/src/lib/emailVerifier.ts:142-159`), although the plan of CAL-070 says that the cache expires.
- `Lead` rows keep `state`, `timezone` and `status`, which can be the AI's verdict. Without a name or number this says little, but next to a phone number that is kept it is more than the opt-out or consent needs.

*Fix:* delete expired verifications daily. Clear the three columns, except `DO_NOT_CALL`, or name them on the page.

### 6. Low: late events from Resend have less effect after the erase
`services/notification-service/src/lib/resendAttribution.ts:103-105`, `routes/resendWebhook.ts:120-165`. Complaints still block the address for everyone, and unsubscribe links work. But:
- a permanent bounce of an erased email now blocks the address for every customer, not only for this one;
- bounces and complaints no longer lower the score of a shared sending domain, because the send can't be found;
- Resend's own `email.unsubscribed` event is dropped. Our links don't use it.

*Fix:* accept the first and note it in the plan, which mentions only complaints. For the last, write a suppression from the event's address when no send is found.

### 7. Low: an existing weaker reason isn't raised
`orgDeletion.ts:262`. `ON CONFLICT DO NOTHING` leaves `BOUNCED` or `MANUAL` where the person also unsubscribed. The app's own rule replaces those (`services/notification-service/src/lib/suppression.ts:8-13`). The address stays blocked, so only the record is wrong. A complaint is rightly kept.
*Fix:* on conflict, set reason and source where the stored reason is `BOUNCED` or `MANUAL`.

### 8. Low: the check doesn't notice a forgotten column
`tests/integration/org-deletion.check.mjs:519-600`. A column that `eraseRule` doesn't name is expected to stay the same, so a new column with personal data on `Lead`, `Contact`, `Campaign`, `CallLog`, `User` or `Organization` passes. In the same way, a new table listed under `erased` before `DealHistory` passes without being erased.
*Fix:* list the kept columns of these six tables and fail on any other. Fail also when a table under `erased` has no rule.

## Answers
- **Organisation filter.** Every new statement has it, the list members through their list. The organisation comes from the verified login or from our own deletion record. *Read.*
- **Foreign keys and order.** Right. Rows that refer to others go first or are removed with them. Contacts, leads and campaigns stay for the calls and consents. A row written between two deletes goes with its parent or in the next pass.
- **Opt-outs.** Lists, marketing, cold email: copied, in lower case. Outreach: always written to the suppression list before the person is marked. Automations: their link writes there directly. Calls: the do-not-call lists, blacklist and marked leads aren't touched. Missing: finding 2.
- **After the erase.** Unsubscribe links carry the address and the organisation still exists, so they work. A reply is recorded as unmatched. It was already dropped for a closed organisation before this branch.
- **Work still running.** No endless retry and no crash found. Workers find no row and stop, or fail once and then stop. Call reports save only cost and outcome. A row written late is erased by the pass at once, after 15 minutes, or daily for 30 days.
- **Lock order.** Saving a send's result and the erase take two tables in opposite order. PostgreSQL would end one of them. The send is then held as unknown and never repeated, or the deletion can be tried again. Rare, no change needed.
- **Redis.** Jobs hold ids only. A running marketing campaign's job also holds the last address reached; it ends and is removed at its next turn, within about a minute.
- **Transaction time.** One statement per table, all but finding 3 with a usable index for the new tables.
- **Calling off a deletion.** Before the erase nothing new is removed, only stopped, as before. The daily pass still needs both the mark and the record. After the erase nothing can be brought back.
- **Customers deleted earlier.** The daily pass erases the rest for those deleted in the last 30 days. Older ones would need one run by an operator; there should be none before go-live.
- **The page.** True except for findings 1, 4 and 5.
- **Would the check catch it?** A forgotten table: yes, with the exception in finding 8. A missing organisation filter: yes, both organisations have rows in every table and the other must stay identical; not for finding 1. A forgotten column: no.
- **Later PRs.** Vapi call ids and the number tables are kept, so part 2b isn't harder, except for the message ids in finding 4.

## Checks
The crm-service suite passes (350 tests, 5 skipped). No off-limits file, migration, dependency, log or secret in the diff.

## Older than this branch
If a deletion is called off before the erase, replies that came in meanwhile stay unread for good (`coldReplyWorker.ts:146-149`), and the person can be emailed again when the customer resumes a sequence that doesn't stop on replies. Leave such replies unhandled instead of closing them.

## Summary for the human
The change does what you approved in D-033, and it can't touch another customer's data. Two things should be fixed first, both small: one leftover isn't erased because the code looks in the wrong column, and people whose "please stop" reply hadn't been read yet lose their place on the opt-out list. Nobody would be emailed because of that, as the deleted customer can't send. Before cold email is switched on, the database needs one index, or deleting a customer could take too long once there are many emails. The page should also say that our email provider keeps copies for a while.

## After the review (main session)

Not rechecked by the reviewer.

- 1, 2: fixed. Markers are found by `type`; people with an unread reply, one that asked to stop, or an open marker go on the suppression list. The check on a real database has such rows for both organisations.
- 3, 6 and the expired addresses of 5: CAL-290. 4: the page says so; the copies at Resend are in part 2b.
- 7: a weaker reason is raised to `UNSUBSCRIBED`; a complaint stays.
- 5 (a lead's state, time zone and status) and 8: open. The first are needed to read the kept consent and call records.
