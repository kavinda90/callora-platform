# CAL-188 security review: a refused email gives its spending cap back

Branch `cal-188-refused-email-cap`, commit 85a2eb4 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Nothing blocks merging. All four findings are Low, and none lets a customer spend more than the cap.

*Run* means the real workers with a fake database, billing and Resend. *Read* means by reading only. No real Postgres or Resend was used.

## Findings

### 1. Low: a failure between the reservation and the claim keeps the reservation, on every try
`services/notification-service/src/workers/coldSendWorker.ts:337-433`, `coldSendAdhoc.ts:226-334`. *Run:* a database error while the opener is saved
(cold) or the hidden rows are made (outreach): nothing is sent, the reservation is not given back, and the next try 30 minutes later reserves again
(two tries, two reservations, none returned). This is what the change is meant to stop, but it needs a failing database, and it errs on the strict side.
*Fix:* cover everything from the reservation to the end of the claim with one `try`, and release in its `catch`. Never release after Resend was asked,
except where the code already does.

### 2. Low: a missing or unreadable Resend key doesn't start the pause
`services/notification-service/src/lib/resendPause.ts:32`. *Run:* `ResendNotSentError`, which `resendClient.ts` throws when our key can't be read or is
malformed, leaves `resendPaused()` false. Everyone is refused alike, yet each person is still reserved, given back and tried every 30 minutes, and may
have an opener generated (once, it is kept). No money is lost.
*Fix:* pause for `ResendNotSentError` too. It also covers a failed connection to Resend, which affects everyone as well.

### 3. Low, only with another setting: above 100 cents nothing is ever given back
`services/billing-service/src/routes/internal.ts:59`, `coldEmailBilling.ts:34`. *Read,* and the branch's test shows 101 refused: with
`COLD_EMAIL_COST_CENTS` above 100, the reservation works and each release answers 400, with only a warning. The cap gets stricter, not weaker. The default is 1.
*Fix:* one line at the setting: "at most 100, or nothing is given back". The limit itself is right and should stay.

### 4. Low, comment only
`services/calling-service/src/services/vapi.ts:231` says that billing-service can't give a call's reservation back. Now it can.
*Fix:* say that calls deliberately don't use it.

## Answers

1. **Giving back too much.** No path found. Each exit releases at most once, and the job runs once (*run,* the branch's tests; *read* for the rest). The
   call isn't repeated, and an unclear answer leaves the reservation. A crash before the release keeps it. A sent or uncertain email keeps it (*run*), so
   D-012 holds. Release and check lock the same row, so they wait for each other (*read*), and the total never goes below zero.
   - *Day and month (read):* the time is taken before the reservation, so around midnight the error is towards keeping it. Only if notification's clock is
     ahead of billing's could a reservation counted before midnight be taken off the new day, by one email's cost. In production both are one process.
   - *Who can reach it (read):* Caddy sends only `/api/*` to edge, and neither edge nor the development gateway forwards `/internal`. In the io bundle the
     token check of calling-service runs before billing's routes, and both production compose files require the token. Standing alone in development,
     billing-service checks no token, as for its other internal routes. The organisation comes from the recipient's row, never from a request.
   - *Limits:* 100 cents and one hour are sound. A send takes at most minutes. They limit one call, not the number of calls, so the token stays the real guard.
2. **Exits after the reservation.** Given back: claim failed, person gone, plan full, opted out, already claimed, spam check, refused by Resend. Kept: sent
   and uncertain. Wrongly kept: finding 1, and a refusal whose result can't be saved in three tries (*run*); that person is then held, so it doesn't repeat.
   Nothing is wrongly given back. The opener has its own reservation, which stays.
3. **The pause.** A customer's own refused domain (403 `validation_error`), a bad address (422) and the limit per second don't start it (*run*). One
   customer's volume can use up our Resend quota and so pause everyone, but then Resend does refuse everyone. All account-wide names given for this review are covered, and any 401.
   - *Hidden outage:* no. Each pause logs an error, the refused send is reported, and after 15 minutes the next refusal logs again.
   - *Lost or skipped people (read, and run for one person):* none. The cold tick changes nobody. Queued jobs and outreach emails move 30 minutes at the same step, so
     some wait longer than the pause. Outreach calls and waits go on. The checks for opt-outs, blocked organisations and earlier sends still come first.
   - *Afterwards:* up to five sends may try at once; if refused, each gives back and the pause starts again. A restart forgets the pause, at the same small cost.
4. **Demo.** Covered. The route's only dial is `placeCall`, which reserves in `assertCanDial` before the claim and the request to Vapi, and refuses if
   the check fails or billing is down (*read;* the demo tests cover both refusals). Only sandbox calls skip it, and they cost nothing. The edge
   bundle's route is not changed by this branch. D-016 item 1 holds.

## Checks
Typecheck clean for billing and notification. Tests pass: billing 722, notification 2,271, calling 1,091, api-gateway 9. The integration check
(`tests/integration/repeat-emails.check.mjs`) needs a database and was not run. No off-limits file, migration, dependency or secret in the diff. Opt-out,
consent and call-hour checks are unchanged. Temporary probes were removed.

## Summary for the human
The change does what it says: an email that certainly wasn't sent no longer uses up a customer's spending cap, and a refused Resend key stops the
attempts for everyone for a while. No way was found to get back more than was reserved, or for a customer to reach the new route. It can be merged. The
four small points all err on the strict side or cost nothing; the first two are worth fixing before cold email is switched on.

## After the review (main session)
1. Fixed: the reservation is held in one place and given back at every exit before Resend is asked, also after an error.
2. Fixed: without a readable key or a connection everyone waits one minute.
3. and 4. Fixed: both comments.
