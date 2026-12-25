# CAL-158 and CAL-159 — security review

Branch `cal-158-email-not-sent` (fb0cc5f) vs `origin/main`, without the generated Prisma client. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

The new 503 makes no caller send twice, retry a job, fail a Stripe webhook, or block a login or password reset. Nothing here must be fixed before the merge. Two backlog claims go further than the code: "a mail server that hangs is given up" (finding 1) and "logged without their text or an address" (finding 3).
No migration, dependency or off-limits file is touched.

## What I ran, and what I only read
Fake keys, fake database, local fake mail servers. Code was changed only in a temporary copy, since deleted.

| Check | Result |
|---|---|
| Tests: notification 1243, auth 196, campaign 115, platform 50, billing 594 | all pass |
| Typecheck: auth, notification, campaign, platform | clean |
| 30 changes, each removing or weakening one condition | 7 noticed, 23 not (question 5) |
| The real route and nodemailer 6.10.1 against slow and refusing mail servers | findings 1 and 2 |
| `forgot-password`, with a notification-service that takes 2 s and answers 503 | finding 4 |
| The weekly coaching worker, with a 503 | finding 5 |

**Only read:** the billing, trial, call-completed, anomaly and platform-admin callers, the gateway and `edge`, the frontend. **Not run:** `npm run test:all`, a real mail provider.

**A mistake of mine:** one test run started in the worktree instead of the copy. It changed only the git-ignored cache file `node_modules/.vite/vitest/results.json`.

## Findings from this change

**1. Low: an email the server took can be reported as failed, and there is no total time limit.** `services/notification-service/src/lib/email.ts:37-39`
- *Run:* a server took the message and confirmed after 16 s. We answered 500 after 15 s. Before, nodemailer waited ten minutes. The SMTP standard also advises ten minutes for this step.
- *Run:* a server that took 4 s for each answer succeeded after 20 s. `socketTimeout` counts only silence, so every answer starts it again. The frontend gives up after 15 s, so finding 4 of the CAL-054 review is only partly solved: a customer can still repeat a test email and pay twice.

No code sends again by itself (question 2).
Fix: a total limit for everything before the message is handed over, and a longer one after it. Report a timeout after the handover as "may have been sent". At least correct the backlog text.

**2. Low: the log doesn't say whether a refusal is permanent.** `services/notification-service/src/lib/vendorError.ts:40-41`, used at `email.ts:62` and `send.ts:166`
*Run:* 550 (unknown mailbox) and 450 (try later) give the same line: `EENVELOPE`, "request failed". The function doesn't read nodemailer's `responseCode` and `command`. Each failure is also logged twice.
Fix: add the number and the SMTP command word. Neither holds personal data.

**3. Low: some lines on these paths still print a whole error.** CAL-159 isn't complete. See question 3.

**5. Low: without SMTP, a finished coaching digest is now marked `FAILED`.** `services/campaign-service/src/workers/coachingDigestWorker.ts:100-106`
*Run:* with a 503, the digest has its text but the status `FAILED`. The coaching page shows "Open" only for `READY` and `EMAILED`, so the customer can't open it. "Generate now" brings it back, at the cost of another Gemini call. Any other send failure already did this; the 503 adds the case where SMTP isn't set up.
Fix: leave the status `READY` when only the email failed, and store the error.

**6. Low: at sign-up, a verification email that failed isn't noticed by auth-service.** `services/auth-service/src/routes/auth.ts:130-140`
This request doesn't use the changed helper. It never looks at the answer, so a 503 or 500 leaves no line in auth-service. The new user can't log in without that email. notification-service does log the failure.
Fix: use `sendNotificationEmail` without waiting for it.

## Older problem

**4. Medium: response time shows whether an address has an account.** `auth.ts:318` (`forgot-password`) and `:249` (`resend-verification`)
*Run:* same status and body, but 13 ms for an unknown address and 2,011 ms for a known one, because only a known one waits for the email. This branch didn't cause it, and shortens the worst case. I found no backlog entry. The hourly limit on `forgot-password` is in the gateway but not in the production `edge` bundle, which allows 200 auth requests per 15 minutes per IP address.
Fix: don't wait for the email, and add the hourly limit to `edge`. Before go-live.

## Answers

**1. Callers of `/internal/send-email`**

| Caller | On a 503 | Sent twice or retried? |
|---|---|---|
| Auth: sign-up, reset, resend | Logged, except finding 6; same answer to the user | No |
| Stripe `invoice.payment_failed` | Logged; the webhook still succeeds | No. The template doesn't exist, so it gets 400 today (CAL-143) |
| Dunning worker | Logged; the state was saved before the send | No, so the reminder is lost |
| Trial expiry | Logged, not counted | No, so the reminder is lost |
| Coaching digest | Finding 5 | No. A manual "Generate now" sends no email |
| Call completed | Logged; the job goes on | No |
| Anomaly check | Logged | No. Its template doesn't exist either (CAL-138) |
| Platform admin send | The admin sees 503 `EMAIL_NOT_CONFIGURED`; audit row says `ok: false` | Only if the admin tries again |

- **Login** sends no email. A password reset still creates its token and answers the same.
- **Outsiders** see no address, template or new error code. Only a platform admin gets the 503 body.
- **`forgot-password`:** same answer, but not the same time (finding 4).
- **Dunning still records a lost reminder as sent:** `dunningWorker.ts:119` writes `lastEmailSentAt` before sending, and the customer sees it as "Last email sent". It also uses up one email from the allowance. Dunning never starts today (CAL-111), so add this to that item.

**2. SMTP time limits** (nodemailer 6.10.1, read and run)
- `connectionTimeout`: until connected. The DNS lookup comes before it and has its own 30 s limit, which we don't set.
- `greetingTimeout`: from connected until the server's first line.
- `socketTimeout`: silence at any point, including the wait for the final confirmation.

So yes, an accepted message can look like a failure. Nothing sends it again automatically: nodemailer doesn't retry, and no caller does. A person might: a user asking for another reset link (harmless, both links work), an admin, or a customer repeating a test email. An automation email would get a `FAILED` log row although it arrived, and the run would continue.

**3. Lines that still print too much**

These handle an address or subject, so a database error's text could contain it:
- `services/notification-service/src/workers/emailAutomationWorker.ts:187` (whole error; the CAL-054 review named it)
- `services/notification-service/src/workers/coldReplyWorker.ts:149` and `:168` (error text; the failed write holds the sender's address)
- `services/auth-service/src/routes/auth.ts:256` and `:325` (whole error; the lookup is by address)
- `services/platform-service/src/lib/audit.ts:25` (whole error; for an admin send, the row holds the recipient)

These print a whole error, but I saw no address in what they handle:
- auth-service: `auth.ts:139`, `:288`, `:367`; `lib/audit.ts:37`
- billing-service: `billing.ts:52`, `:72`; `dunningWorker.ts:135`, `:161`, `:213`
- campaign-service: `callCompletedWorker.ts:62`, `trialExpiryWorker.ts:25`
- platform-service: `anomalyWorker.ts:59`
- notification-service: `emailCampaignWorker.ts:349`

No line prints an address or subject directly.

**4. Lost information.** The SMTP number and step (finding 2). A failed login (`EAUTH`), a refused address (`EENVELOPE`) and a timeout (`ETIMEDOUT`) can still be told apart. Database errors keep their name and `P` code, which is enough. The automation path still stores the full SMTP text in `EmailLog`, but `/internal/send-email` writes no such row, so for our own email the log is the only trace. Failed calls to notification-service now log only `TypeError` in auth, trial and anomaly, without the cause, such as `ECONNREFUSED`.

**5. Do the tests prove the rules?** For the route, yes: the 503, the greeting and silence limits, and no address or server text when a send fails. No test noticed these 23 changes:

| Area | Not noticed |
|---|---|
| `email.ts` | No connection limit; only the name logged on failure, without the code; the whole error for a failed `EmailLog` write (2 changes); an address in the "Skipped" line |
| `send.ts` | The whole error logged for a meter failure (2) or a failed `EmailLog` write |
| Other notification files | The whole error in `audit.ts`, `queue.ts`, `webhookEmit.ts`, `coldEmailInbound.ts`, `resendWebhook.ts` |
| `auth.ts` | All 5: failed answer not logged, address logged, whole error logged, failed answer thrown inside the helper, **helper rethrows** |
| `trialExpiryWorker.ts` | All 3: address logged, whole error logged, **failed answer counted as sent** |
| `anomalyWorker.ts` | Both: address logged, whole error logged |

The two in bold matter most. If the auth helper threw, sign-up would answer 500 after creating the account. Add one test for each caller where notification-service answers 503 and where it can't be reached.

## Suggested follow-ups
- **Before go-live:** finding 4.
- **Soon, small:** findings 1, 2, 3, 5 and 6, with the caller tests from question 5.
- **Add to CAL-111:** set `lastEmailSentAt` only after a successful send.

## Summary for the human
An email that couldn't be sent is now reported as an error, no caller sends twice because of it, and the branch can be merged. Before go-live, fix the older problem that the response time of "forgot password" shows whether an address has an account; the smaller gaps in time limits, logs and tests can follow.

## After the review (main session, 2026-12-25)
- **2 and 3: fixed.** The SMTP number is logged, and the lines named under question 3 log only a name and code.
- **4 and 6:** fixed on the CAL-145 branch: forgotten password and resend don't wait for the email, `edge` limits them, and sign-up uses the helper that checks the answer.
- **1 and 5:** CAL-163. The backlog text of CAL-158 is corrected.
