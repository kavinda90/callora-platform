# CAL-163: our own emails end in time and say what is known

## Acceptance criteria
1. Sending one of our own emails, or a test of a campaign, takes at most 12 seconds in all, however slow the mail server is. The web app waits 15. The test send's billing checks come on top (up to 10 seconds), so with both slow the page can still give up first.
2. If the email may have been sent (a timeout, a lost connection), the answer is 502 and says so. A refusal stays an error, as before.
3. A coaching digest whose email failed stays `READY` and can be opened. If the email may have been sent, it isn't sent again.

## Plan
- notification-service: one limit around `sendMail` in `lib/email.ts`; `routes/send.ts` and the test send ask the existing `outcomeOf` what a failure means. Automation emails have their own handling (CAL-169) and stay as they are.
- campaign-service: `coachingDigestWorker` writes the reason, not the status; `emailedAt` marks an email that may be out.
- platform-service: the audit row of an operator's email names no outcome for a 502.
- No caller of `/internal/send-email` tries again by itself, so the new status sends nothing twice.
