# CAL-054 — security review

Branch `cal-054-test-send` (667a4da) vs `origin/main`, without the generated Prisma client. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-131-prospect-email.md`, criteria 10 to 19. Decisions: D-011, D-012.

**Verdict:** PASS WITH NOTES

A test send reaches only the stored address of a user in the caller's organisation, and every check must pass first. An automation email waits when a check can't run, and goes out once afterwards. I found no way around either rule.
This change brings four Low findings. None blocks the merge. No migration, dependency or off-limits file is touched.

## What I ran, and what I only read
Fake keys, fake database and fake SMTP. Code was changed only in a temporary copy, since deleted.

| Check | Result |
|---|---|
| notification-service tests and typecheck | 1236 pass, typecheck clean |
| Root guards: blocked organisations, tenant auth, tenant writes | 276 pass |
| 43 conditions removed or weakened, one at a time | 39 noticed, 4 not (question 9) |
| The automation worker on real BullMQ 5.76.4 and a local Redis | Question 5. Retry shortened to 0.7 s, lock to 0.6 s; the database was still a fake |
| Line breaks in the subject, through real nodemailer | No extra header, no extra recipient |

**Only read:** the frontend (not typechecked: no `node_modules` there; criterion 15 still needs a look in a browser), the gateway and `edge` limits, sign-up, team settings, billing's spend cap, organisation deletion. **Not run:** the full `npm run test:all` (criterion 19).

## Findings from this change

**1. Low: the team check doesn't ask whether the address was confirmed.** `services/notification-service/src/routes/emailMarketing.ts:442-445`
No hole today. Users are created only by sign-up, each in a new organisation, and nobody can log in before confirming the address. If an invitation feature later creates the user row first, an admin could "invite" any address and mail it their own text.
Fix: add `emailVerified: true` to the query, with a test. Anyone who can log in already meets it.

**2. Low: a test send has no limit of its own.** `emailMarketing.ts:429`
The gateway allows 120 requests a minute per user, shared with the user's other requests. No code or seed I found sets `maxEmailsPerMonth`, and an empty value means unlimited. So the real limit is the spend cap: by default $100 a day at 1 cent each, or about 10,000 emails a day. They reach only the customer's own users, but leave from the address we use for password resets, so complaints hurt our reputation.
Fix: `orgRateLimit`, for example 10 a minute per organisation, as campaign sending has.

**3. Low: a check that can never succeed is retried every minute for ever, unseen.** `services/notification-service/src/workers/emailAutomationWorker.ts:183-185`
*Run:* with an `email` in the run's context that isn't text, the suppression check throws every time, and the job came back for as long as I watched. BullMQ reports no failure for a delayed job, so no alert fires. The log line doesn't say which check failed or why. Nothing is sent or charged. Today's only trigger stores no email, so this can't happen yet.
Fix: treat a recipient that isn't text as missing, log the check and the error's name, and raise an alert after about an hour of retries.

**4. Low: a slow mail server can look like a failure.** `services/notification-service/src/lib/email.ts:26-35`, `frontend/src/lib/api.ts` (`rawRequest`, 15 s)
By reading: the billing check may take 10 s, and SMTP has no time limit of ours. The wizard gives up after 15 s while the email still leaves, so the customer tries again and gets, and pays for, two.
Fix: a shorter billing limit and SMTP timeouts that together stay under 15 s.

## Answers

**1. Can it reach someone outside the organisation?** No.
- **Merge tags:** they change only subject and body. The recipient is the stored address.
- **A user's address:** it comes from sign-up. No route lets an admin or user change it, and there are no invitations. See finding 1.
- **Unicode and case:** the input check refuses non-ASCII addresses, lists, line breaks and display names (run). Case is ignored, and mail goes to the stored spelling.
- **Subject:** `\r\n`, `\n` and U+2028 add no header (run).
- **Removed users:** there is no "remove user". Deleting an organisation replaces the addresses, and a deleted organisation is refused anyway.

**2. Do refusals reveal another customer's data?** No. Another organisation's user and an unknown address get the same answer, after the same query. So do another organisation's campaign and a missing one. The suppression answer comes only for the customer's own users. It can reveal that a teammate's address is on the global list, which is acceptable.

**3. Order of checks.** Safe: team, suppression, blocked, spend cap, meter, send.

| Stops at | Spend cap | Email unit | Log row |
|---|---|---|---|
| Not on the team, blocked, or a failed lookup before the cap | none | none | none |
| Suppressed | none | none | `SUPPRESSED`; none if the organisation is deleted |
| Spend cap reached, or billing answers an error | none | none | none |
| Billing times out | perhaps 1 cent | none | none |
| Allowance used up, no subscription, or the meter fails | **1 cent stays** | none | none |
| SMTP fails or isn't configured | **1 cent stays** | **1 stays** | `FAILED` |

Billing has no way to give a reservation back. The amounts are tiny and err on the safe side.

**4. Volume.** See finding 2. The gateway limit applies in both the gateway and the production `edge` bundle, per user and per process.

**5. Automations, on real BullMQ.**

| Case | Result |
|---|---|
| Suppression check fails 6 times | Sent once; no attempt used |
| Run lookup fails 6 times, with 3 attempts | Sent once |
| Sent, then both database writes fail | Not sent again; the next step goes out |
| Killed after `sentStep` was stored | Not sent again |
| Lock lost before `moveToDelayed` | BullMQ recovers the job; sent once |
| Paused while waiting | Not sent |
| **Killed after SMTP accepted, before `sentStep`** | **Sent twice** |
| **Killed after the next step was queued** | **The next step is sent by both jobs** |
| **Killed twice before sending** | **Never sent**; the job fails and the run stays `RUNNING` |
| **Sent, then one database write fails** | Sent once, but the run becomes `FAILED` and **later steps never go out** |

The four in bold are older gaps; this change makes none of them worse. The first breaks D-012: an uncertain email must not be repeated. They can't happen today: BullMQ refuses the first job's id, `tick:<run>` (run), campaigns are off, and the only trigger stores no recipient. They must be fixed before automations are switched on (entry A). The 60-second retry does no harm apart from finding 3.

**6. Other callers of `sendTenantEmail`.** None: the automation worker is the only one. Password reset, verification, welcome, trial, digest and payment reminders all go through `/internal/send-email`, which uses `sendEmail`. For them, only the log text changed.

**7. Who ignores `false`?** One caller: `services/notification-service/src/routes/send.ts:157` answers `ok: true` without SMTP. So a password reset or payment reminder is reported as sent when it wasn't. This is old, and the plan leaves it out of scope, but it has no backlog entry (entry B). The test send handles `false` correctly.

**8. Logging.** The test send logs no address, subject or vendor text (run). These older lines still can:
- `send.ts:160` prints the whole SMTP error, which can hold the address. This undoes the clean-up in `email.ts` for all our own email.
- `send.ts:135`, `:149` and `:152`, `email.ts:145`, `:172` and `:215`, `emailAutomationWorker.ts:187` and `lib/audit.ts` print whole database errors.

The `EmailLog` row keeps the SMTP error text, and the audit row the address, as before.

**9. Do the tests prove the rules?** Yes, for every rule that decides whether an email goes out. Four removals went unnoticed, none of which lets an email out:
- the `[TEST]` prefix in the subject
- the 10-second limit on the billing check
- an address printed when the log row can't be written (`logTestSend`)
- a failed `updateData` after a send, which must not fail the run

## Suggested backlog entries (older problems)
- **A. Automations: no repeated or lost email** (Medium, compliance, before automations are switched on; could join CAL-037). Record the step in the database before sending, and don't repeat an uncertain one (D-012). Let a job handle only the step it was queued for. Find runs left `RUNNING` with no job. Don't end the run when a write fails after a send. Fix the refused job ids `tick:<run>` and the four-part one used after a branch. Check the spend cap (CAL-128).
- **B. Required email must not be reported as sent when it wasn't** (Medium, before go-live). `/internal/send-email` should answer 500 when `sendEmail` returns false, and the service should warn at start-up in production without `SMTP_HOST`.
- **C. No addresses or vendor text in the email logs** (Low). The lines under question 8: log the error's name and code only.

## Summary for the human
Test emails can now go only to people in the customer's own organisation, and nothing goes out if any check refuses or can't run. Nothing in this change needs fixing before the merge. I would soon add two small things: count only confirmed addresses as team members, and limit test emails per minute. Automation emails now wait when a check can't run, and go out once when it can. A server crash at the wrong moment can still send an automation email twice or lose it. That problem is older and can't happen today, because automations can't start, but it must be fixed before they are switched on. Still to do from the plan: look at the refusal message in a browser, and run the full test suite.

## After the review (main session, 2026-12-25)
- **Findings 1 and 2: fixed**, with tests. Only confirmed addresses count as team members, and an organisation can send 10 test emails a minute.
- **Finding 3 and suggestion A:** CAL-157. **Finding 4 and suggestion B:** CAL-158. **Suggestion C:** CAL-159.
- **Criterion 19:** every suite was run by the main session. **Criterion 15** (the wizard in a browser) is still open.
