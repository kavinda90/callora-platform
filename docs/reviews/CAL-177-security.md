# CAL-177 security review: the qualified lead email

Branch `cal-177-qualified-email`, commit fc0bac9 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. Nothing blocks the merge; findings 1 and 2 are one line each and best fixed first.

*Run* means the tests, or changes tried on a temporary copy. *Read* means by reading only. No vendor and no database was used, so real races in PostgreSQL weren't run.

## Findings

### 1. Low: an organisation deleted while the AI answers still gets the email
`services/campaign-service/src/workers/callCompletedWorker.ts:294`. *Run:* the deletion is checked only at the start of the job. If it is requested during the AI's answer (60 seconds at most), the email still goes out.
The notification service can't stop it, because it isn't told the organisation. Once the data is erased, no address counts as confirmed (*read*), so the window is short.
*Fix:* add `organization: { gdprDeletedAt: null }` to the query that looks for an opt-out again, with a test.

### 2. Low: two links in the footer lead nowhere
`services/notification-service/src/emails/qualifiedLead.ts:67`. *Read:* "Manage preferences" and "Unsubscribe" open `/preferences` and `/unsubscribe`, and the app has neither page. This email can go out for the first time now, so an admin who wants fewer of them finds a dead end.
*Fix:* remove `includeUnsubscribe: true` here. Two older emails (`welcome.ts:69`, `trialExpiry.ts:67`) have the same links: backlog.

### 3. Low: no limit on the number of emails, and no way to turn them off
`callCompletedWorker.ts:288`. *Read:* one email per qualified call, so a large campaign can send an admin hundreds. They count towards no email allowance. The number of calls is limited, which also limits these.
*Fix:* none needed for D-022. Backlog: a switch in the settings, or a daily summary.

## Answers
- **Once per call.** The claim has a unique key per call and is taken before the AI is asked. A repeated job, or two at once, sends one email (*run*); without the claim check, tests fail (*run*). After a crash or a failed send the email is lost, not repeated (*read*).
- **Organisation and recipient.** The admin is found through the lead's own organisation and needs a confirmed address. Without either filter, tests fail (*run*). With several confirmed admins, one gets it (*read*).
- **Demos.** None; without the check a test fails (*run*). Simulated sandbox calls never reach this worker (*read*).
- **Opted-out leads.** Checked again after the AI's answer (*run*).
- **Suspended or overdue organisations.** The result of a call that took place is still handled, on purpose (CAL-124), so the email goes out (*read*; *run* for the worker, which doesn't look at the status).
- **Names from outside.** Escaped in the HTML and the hidden preview text. The subject is plain text, and the mail library turns line breaks into spaces, so no header can be added (*run*).
- **Link.** Built from our own setting and the lead's campaign id. The page exists, and loads the campaign through the signed-in user's API (*read*).
- **What the person called says.** It can at most cause one wrong "qualified" email. No transcript or summary is in it, the score is kept between 1 and 10, and the email says that the AI can be wrong (*read*).
- **The person called.** Gets nothing: the only recipient is the admin's address (*read*).

## Checks
All 441 tests of campaign-service and 2,492 of notification-service pass, and both typecheck. No off-limits file, migration, dependency or secret in the diff.
D-022 is on the branch `cal-173-call-countries`, not yet here: merge that too, so that the approval is on `main`. The comment "The email needs 60" in `demoCallCompleted.test.ts:97` is out of date.

## Summary for the human
The customer's own admin gets one email at most for each call that the AI marks as qualified, and the person called gets nothing. Two small fixes are worth making first:
no email if the organisation is deleted at that very moment, and no footer links to pages that don't exist. A switch to turn these emails off can come later.

## After the review (main session)
1. Fixed, with a test. 2. The links get a page with CAL-217, which must be merged before this is deployed. 3. CAL-217 lets a person turn this email off.
