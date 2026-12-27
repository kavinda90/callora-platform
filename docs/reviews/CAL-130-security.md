# CAL-130 security review: who may register a sender domain, and when it is given up

Branch `cal-130-sender-domains`, commit 17ff114 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Fix finding 1 before merging; the rest can follow.

*Run* means the real routes and job on the tests' stand-in database with a stand-in for Resend, or two sessions on a throwaway PostgreSQL. *Read* means by reading only.

## Findings

### 1. Medium, new: the domain we run on is not on the list of our own
`services/notification-service/src/lib/domainRelease.ts:19` lists four domains. The production site and the sender of our own emails are under `redotglobal.agency` (`.env.production.example:16` and `:71`), which is missing. That name and one under it were accepted for a customer (*run*). It can't send without our DNS records, but we could no longer register it ourselves until it is released, and criterion 1 isn't met.
*Fix:* add `redotglobal.agency` to `OWN_DOMAINS` and to the test at `domainRelease.test.ts:93`.

### 2. Low, new: two rows are locked in the opposite order to the senders
`domainRelease.ts:99-100` locks the domain, then its mailboxes. `recordSenderUse` (`lib/senderPool.ts:205`) writes the mailbox, then the domain. In that order PostgreSQL ended one of the two with a deadlock error (*run*, with the same statements on small tables). If it is the sender's, the email has gone out but isn't counted against the daily limits or reported as usage (`workers/coldSendWorker.ts:590`). If it is the deletion's, nothing has been asked of Resend yet and it can be repeated. It needs a deletion just as an email of that domain finishes, so it is rare.
*Fix:* swap lines 99 and 100.

### 3. Low, new: the job removes an unverified domain with a mailbox that we paused
`domainRelease.ts:175` doesn't ask `heldByOperator`, as the customer's deletion does (line 151). After 14 days the domain and the paused mailbox were gone (*run*), and a new registration starts with an active one. The domain never sent, so no score is lost.
*Fix:* also return `KEEP` if one of its mailboxes is held, and add a test.

### 4. Low, new: the limit of five can be passed by registering at once
`domainRelease.ts:55` counts before Resend is asked and nothing locks the count, so requests that overlap can all see the same number (*read*; three overlapping requests on the stand-in database didn't show it). The limit of five registrations a minute keeps the excess small.
*Fix:* none needed now. If it matters, count again after the row is stored and undo the registration.

## Older than this branch
- **Low:** any member of an organisation can manage its sender domains; no cold-email domain route asks for a role. Deleting now follows the same rule (`routes/coldEmailDomains.ts:154`). Consider `requireRole("ADMIN")` for registering and deleting (*read*).
- **Low:** the operator's registration route returns Resend's own error text (`routes/coldEmailAdmin.ts:84`). Only operators see it (*read*).

## Answers
- **Other customers.** Another customer's domain and our shared ones give 404 and nothing is asked of Resend (*run*, tests). The owner is checked again with the row locked. Refusals name no customer. That a name is taken could be seen before; that a name is next to a stopped or shared one is new, and follows from criterion 2.
- **Ways out of a stop.** Suspended, cooling down, has sent, or a paused mailbox: refused (*run*, tests). The check for "has sent" needs the emails' rows, and a customer can't remove those: a step or mailbox that has sent stays (*read*). Deleting the whole account frees a name that was cooling down or had a low score; only a suspended name stays blocked, as the plan says.
- **Spelling.** Capitals and subdomains are caught and a trailing dot is refused (*run*). Lookalike names are not blocked; the plan doesn't ask for it.
- **The job.** It keeps shared, suspended, once verified and young domains, and one that Resend can't tell about (*run*, tests). It looks again with the row locked. "Deleted" is `gdprDeletedAt`, which nothing in the code takes back (*read*).
- **Failures halfway.** With the database failing after Resend had deleted, the row stayed and a second try finished it (*run*). A registration that can't be stored is undone at Resend, unless its ID is stored on a row (*run*, *read*).
- **Locks during the request.** Resend gets 4 seconds and the transaction 15. Only writes to that one domain and its mailboxes wait; choosing a sender for others doesn't. Each deletion holds one database connection, at most five a minute per customer, and the log of the key's use doesn't make it wait for a second one (*read*).
- **What is deleted at Resend.** The ID comes from the locked row, never from the request, and is unique (*read*).
- **Resend's text.** It reached neither the answer (*run*, tests) nor the log, which gets only the described error (*read*).
- **The tests** prove the main points, but their database has no locks. The order of locks and overlapping requests are held by no test.

## Checks
The 27 new tests, the 341 of `domainStatus` and `tests/crash-guard.test.ts` pass, and notification-service typechecks (*run*). The frontend was only read. No off-limits file, migration, dependency or secret in the diff. The uncommitted generated Prisma files aren't part of the branch.

## Summary for the human
Customers can't touch each other's domains, and can't use deletion to escape a suspension, a cooldown or a bad score while they keep their account. One thing should be fixed before merging: the domain our site and emails use today is missing from the list of our own, which is one word in one line. Swapping two lines avoids a rare clash with an email being sent, and the daily job should leave a domain alone if we paused one of its mailboxes.

## After the review (main session)
1. Fixed, with a test. 2. Fixed: the mailboxes are locked first. 3. Fixed, with a test. 4. Left: five registrations a minute keep it small.
The two older points are CAL-237.
