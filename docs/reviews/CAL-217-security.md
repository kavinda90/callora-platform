# CAL-217 security review: unsubscribing from Callora's own emails

Branch `cal-217-own-unsubscribe`, commit 158a055 against `cal-215-own-email-links`. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Fix findings 1 and 2 before merging; each is one line. The rest can follow.

*Run* means with the real routes on loopback, the tests' fake database and no mail server. *Read* means by reading only.

The migration is added by a human and isn't a finding. But the column must exist before this code runs: the login reads the whole user
row, so without it nobody can sign in.

## Before merging

### 1. Low: the page doesn't say that lead alerts stop too
`frontend/src/app/unsubscribe/[result]/page.tsx:14`. It names "tips, reminders or summaries". The link also stops the email about a newly
qualified lead, which a customer may rely on, and there is no way yet to turn it on again.
*Fix:* "Callora won't send you tips, trial reminders, new-lead alerts or weekly summaries any more."

### 2. Low: an email that must be sent is reported as sent when it wasn't
`services/notification-service/src/routes/send.ts:134`. *Run:* with `required: true` the answer is still 200, also for an address in other
capitals or one without an account. *Read:* only the platform admin's send route uses `required` for these emails, so that failures are
loud; it now tells the admin "ok" and writes that into the audit log.
*Fix:* `if (required) return res.status(409).json({ error: "UNSUBSCRIBED" })`, as `ORG_CLOSED` does a few lines above.

## Later

### 3. Medium, legal: our own optional emails have no postal address (on main too)
`services/notification-service/src/emails/_layout.ts:70`. *Read:* the footer names the company only. CAN-SPAM and CASL ask for a postal address
in commercial email, and at least the trial reminder sells a plan. *Fix:* add Redot Global's confirmed address before go-live. The
backlog has this for customers' emails (CAL-140, CAL-127), not for ours.

### 4. Low: the error page's second way doesn't work for these emails
`frontend/src/app/unsubscribe/[result]/page.tsx:18`. It says to reply with "unsubscribe". *Read:* our own emails come from a no-reply address, and
only replies to cold email are read for opt-outs. This matters only when the link fails. *Fix:* say "try again in a few
minutes" and name an address that someone reads.

### 5. Low: a program that opens links can unsubscribe a customer
`services/notification-service/src/routes/emailCompliance.ts:88`. *Read:* opening the link is enough, and some companies' mail filters open every link. For
cold email that errs on the safe side; here a customer quietly loses the lead alerts. *Fix:* the switch in the settings, already planned as
"later" in the backlog row. Do it before go-live.

### 6. Low: a summary that wasn't sent is shown as emailed
`services/campaign-service/src/workers/coachingDigestWorker.ts:108-111`. *Read:* it doesn't look at `skipped` and saves `EMAILED` with a time,
which the coaching page shows. This already happens for a deleted organisation. *Fix:* leave the time as it is, so that no new summary is
generated and paid for, but show "Ready" instead.

### 7. Low: the choice is missing from the data export
`services/crm-service/src/services/orgExport.ts:28-36`. *Read:* users are exported with a fixed list of fields. *Fix:* add `optionalEmailsOffAt`.

## Answers

1. **Token as a login: no.** *Run:* the shared session check, which every service uses, answers 401 before it reads the database. *Read:* the
   gateway wants a user and an organisation, and its limiter ignores the token. The platform has another secret, the frontend's session is
   encrypted, password reset looks up a stored random token, and the OAuth states have another form.
2. **Other tokens: no.** *Run:* a login token gets 400, a token of a cold email changes no user, another key is refused. Only
   `lib/ownEmails.ts` signs `calloraUser`. The token never expires, which is right for an unsubscribe, and it can do nothing else.
3. **Order of the checks.** Deleted organisation, then the choice, then the quota: a skipped email costs nothing (*run*, the branch's test). If the
   choice can't be read, the answer is 500 and nothing is sent.
4. **`to`.** *Run:* a list of one address is checked and sent to that address. Two addresses, an object, a number, a line break and other
   capitals send nothing. So the address checked is always the address used. *Read:* the callers pass the address as stored.
5. **Placeholder in a customer's text.** *Run:* it becomes the recipient's own link, in the recipient's own email, still escaped. The
   subject isn't replaced. Nobody else sees the link.
6. **Headers.** *Run, with the real mail library:* both headers are correct. They hold only our own address and an encoded token.
7. **Sent without a link, or stopped by mistake?** Neither. The four optional templates are the same four that have the link; password, address
   and payment emails don't go through the check and have no link (*run*).
8. **`skipped: true`.** *Read:* the welcome, trial and qualified-lead senders only look for an error, so nothing is repeated. The trial's count
   in the log includes skipped ones. The weekly summary is finding 6.
9. **Logs and tenants.** No address or token is logged. The choice belongs to one user, found by the signed id. It doesn't touch the
   customers' own suppression lists.

Off-limits files: none changed. No new costs. *Run:* 2,227 tests of notification-service and 1,515 root tests pass.

## Summary

The link does what it says, for one person only, and can't be used to sign in. Emails that people need, such as password resets and payment
reminders, always go on. Two one-line fixes should come first: the page should mention lead alerts, and an admin should be told when an email
wasn't sent. Before go-live, add a postal address to these emails and a switch to turn them on again. The
new column must be in the database before the code runs.

## After the review (main session)
- **B1 fixed:** the page names everything that stops. Turning it on again is filed in CAL-218.
- **B2 fixed:** 409 when the email is `required`.
- **B3, B5** and the rest of **B4** (an address that someone reads) are filed as CAL-218. The error page now says to try again in a few minutes.
- **B6 fixed:** a skipped weekly summary stays "Ready" and isn't written again.
- **B7 fixed:** the choice is in the data export.

## After merging the later work (main session)
The migration `20261226010000_user_optional_emails_off` is added: one nullable column. The unsubscribe check now stands next to the later rules for uncertain results (CAL-163) and the digest's claim (CAL-182): a digest that was skipped keeps its claim, so it isn't written again that week. All suites pass. The merge itself wasn't reviewed again.
