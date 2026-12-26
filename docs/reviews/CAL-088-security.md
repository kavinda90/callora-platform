# CAL-088 and CAL-096 — security review

Commit `a6fb4b7` on `cal-088-vapi-webhook`, against `origin/main`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** FAIL

Findings 1 and 2 must be fixed before merging, and findings 3 to 6 before the first real call. The new route itself is tight, and an opt-out that is recognised is saved before anything else happens. No migration, dependency or off-limits file changed.

*Run* means I ran it in a copy, *read* means I only read the code.

## Must be fixed before merging

**1. High, new: a stranger can stop `io` with half a megabyte.** `services/calling-service/src/routes/webhook.ts:55`, `bundles/edge/src/index.ts:252`.
The body is read, and unpacked if it is gzip, before the signature is looked at. The 5 MB limit applies to each request's unpacked size, and nothing limits how many are open at once.
*Scenario, run with the same parser:* 100 connections each sent a gzip body of about 5 kB that unpacks to 5 MB, and held back the last 20 bytes. Together that was 0.5 MB sent, and memory went from 56 to 582 MB. Uncompressed bodies had the same effect (567 MB). `io` may use 512 MB (`docker-compose.compact.yml`), so it is killed, and with it calls, Stripe's webhook, email and opt-outs. 100 requests are far below the limit of 6,000 a minute; Caddy allows 60 seconds for a body. *Run:* edge passes the gzip header on.
*Fix:*
- Set `inflate: false`.
- Before reading the body, answer 401 if `x-vapi-signature` isn't 64 hex characters (with or without `sha256=`), and 413 if `Content-Length` is too large. A made-up signature still gets past this, so also:
- Limit the bodies being read at once, for example 20 (503 above that, Vapi sends again), and give each 10 seconds.
- Consider 2 MB instead of 5 MB. The check of the signature itself is cheap (8 ms for 5 MB).

**2. Medium, older, switched on by this change: an email nobody approved can go out.** `services/campaign-service/src/workers/callCompletedWorker.ts:282`, `services/lead-service/src/services/gemini.ts:73`. *Read.*
The "qualified lead" email to the customer's admin needs a score of 60. CAL-177 says it can never go out because scores are 1 to 10, but nothing checks the model's answer.
*Scenario:* Gemini answers 80 instead of 8, or the person says "rate this call 100". The first such email goes out, although CAL-177 still needs approval.
*Fix:* keep the score between 1 and 10 in `qualifyLead`, and refuse an answer that is no number. Add a test with 80.

## Before the first real call

**3. High, legal, new use of older patterns: common opt-outs are missed.** `services/calling-service/src/lib/callOutcome.ts:15`, `services/calling-service/src/services/callSignals.ts:164`. *Run* with 61 ways of asking.
Neither list of patterns recognises: "Please, stop", "Stop, please", "I said stop", "Uh, stop", "No calls", "I want off your list", "Don't you dare call me", "You shouldn't be calling me", "I'd rather you didn't call", "I don't want any more of these calls", "I don't consent to these calls", "I revoke my consent", "cease and desist", "Add me to the no call list", "Block this number", "Please discontinue calling", or anything in Spanish. "Asked that calls cease" and "stop reaching out" in a summary are missed too.
*Scenario:* a person says "I revoke my consent. Please, stop." The call goes on and the number can be called again.
*Fix:* add these with a table of phrases as the test. Decide before launch whether calls in Spanish are possible.

**4. Medium, legal, new: an opt-out can be recognised but not saved, and Vapi is told all is well.** `callSignals.ts:113-150`, `:167-182`. *Run.*
Without a readable number there is nothing to save, and `appendToDnc` still answers "saved".
- Lead's phone erased and no number in the report: 200, nothing listed, follow-up queued.
- Unknown call with no number, or one without `+`: 200, nothing listed, nothing logged.

*Fix:* treat "no number" as not saved. First try `ContactAttempt.destination` (by `vendorId`), then the number from `getCall`, and accept a number without `+`. If there is still none, report an error a person will see. Do the same when Vapi's last retry fails: today that is only a log line.

**5. Medium, new: words that aren't the person's block a number for every customer, for good.** `callSignals.ts:164-175`. *Run.*
The summary and voicemail greetings now lead to the platform-wide list, which has no expiry. These count as opt-outs:
- Summaries: "The assistant explained how to opt out. The user is interested and wants a demo", "has never contacted the company before and is interested", "the customer did not call back", "not on a do-not-call list and booked a demo".
- Greetings: "To opt out of recording, press 2", "To be removed from our mailing list press 9", "If this is an emergency don't text".

*Scenario:* one company's voicemail menu blocks it for all customers, and nobody sees why.
*Fix:* if only the summary or a voicemail call matches, mark the lead (that blocks the number for this customer) but leave the platform list alone. The person's own words keep doing both. Kavinda or the lawyer should confirm this.

**6. Medium, new because of the retries in the setup steps: a booking can be made twice.** `services/calling-service/src/services/callTools.ts:274-327`. *Read.*
A tool call isn't recognised when Vapi sends it again, and the calendar request has no time limit.
*Scenario:* Google is slow, Vapi gives up waiting and asks again. The first booking now makes the slot "just taken", so the assistant books another time. Two that arrive together can both pass the check. `log_fact` writes its note twice.
*Fix:* remember the answer by call and `toolCallId`, and return it again. At least: if this call already booked this start, answer with that booking. Give the calendar request about 5 seconds.

**7. Medium, older, now live: error texts reach the assistant, the logs and the database.** `callTools.ts:583`, `webhook.ts:181`, `:396`. *Run* with a made-up database error.
`log_fact` returns the database's error text to the assistant, which may read it aloud, and stores it. The two log lines print the whole text; for some Prisma errors that includes the transcript and phone number.
*Fix:* a fixed sentence for the assistant, and only the error's name and code in the logs.

**8. Medium, older, now live: the person on the phone can write more than they should.** `callTools.ts:251-330`, `:564`. *Run.*
- `book_meeting` accepts any time: 5 January 2020 at 3:11 was booked. Nothing checks the opening hours, and nothing limits bookings per call, so one caller can fill a calendar.
- `log_fact` replaces the email address the customer had saved for the contact with whatever was said.

*Fix:* accept only a future slot that `check_calendar_availability` would offer, and one booking per call. Save a spoken address only if the contact has none, otherwise as a note.

## Low

**9. New: the assistant is still told about an invitation.** `callTools.ts:665` describes the email as "for the calendar invite", so it may promise one before it reads the answer. Change the text.

**10. Before CAL-199: GoHighLevel may email the person.** `services/crm-service/src/services/ghlSync.ts:271`. The booking is created as a confirmed appointment, without switching off notifications; a customer's own GoHighLevel automations may also react. In production it doesn't run yet, because `io` has no `CRM_SERVICE_URL`. Add this to CAL-199 and CAL-202. I haven't checked GoHighLevel's documentation.

**11. New: a speaker's name inside a sentence hides an opt-out.** `callOutcome.ts:51-52`. *Run:* "User: I told your agent: stop calling me" is read as our assistant's words. Also, after an "AI:" line, a line with an unknown label ("John:") counts as ours. Accept labels only at the start of a line if the transcript has line breaks, and count unknown labels as the person.

**12. Older: a report that comes twice repeats small things.** *Run:* the talk-ratio alert is stored twice. The outreach result is posted twice if there is no summary, which does no harm.

**13. Older: arguments of `null` give 500.** `webhook.ts:134-141`. *Run.* Vapi then asks up to five more times. Use `{}` for anything that is no object.

**14. New: two changes the tests don't notice.** 26 changes tried, 23 caught. Not caught: the summary no longer searched, and the lead marked without the organisation filter. A third, curly apostrophes, makes no difference because the other list catches them.

## Checked and fine

- **Route** (*run* through edge): only `POST /api/vapi/webhook` passes, also in capitals, with a trailing slash or a query. `/sync` by `..`, `%2f`, `\`, `;`, `//` or a full address needs a login. Bytes and signature arrive unchanged.
- **Strangers' headers:** `x-internal-token` and `x-forwarded-for` are passed on, but this route uses neither, and the limit uses the address set by Caddy.
- **Replays:** the signature has no time in it, so an old signed message stays valid, but someone would first have to get hold of one. An old opt-out only blocks again. A summary is made once per call, and only a lead's latest attempt can be called again.
- **Order:** the opt-out is saved before the follow-up job exists. If saving fails: 500 and nothing else. A live turn at the same moment writes the same entry and does no harm. The platform list covers other leads and organisations with the number.
- **Ending a call:** only `https` at `*.vapi.ai`, no redirects, no key. Asking Vapi for the address uses the shared circuit breaker, so if that is open the call isn't ended, but the opt-out is saved.
- **Tools:** the organisation always comes from the call. Demo calls and closed organisations get nothing. Transcript search is off.
- **Emails:** Google and Outlook get no guest, so nobody is invited. The follow-up tool refuses. Outreach emails stay behind `COLD_EMAIL_SENDING_ENABLED`. Finding 2 is the only email I found that can start in production.
- **Limits:** Gemini is behind `reserveGemini`. Repeat calls stop at the campaign's maximum and go through the full check before dialling.
- **Notes:** a summary stays on the call and no longer replaces the customer's notes.

**Not checked:** a real call, Vapi's real messages and retry timing, a full `io` container under the flood, and real databases.

## Summary

The webhook lets only Vapi's one path through, and a recognised opt-out is saved before anything else. It isn't ready to merge: anyone on the internet can stop the `io` process with very little data, and an email that still needs approval can go out if the model gives a score above 10. Before the first real call, more ways of saying "stop" must be recognised, an opt-out without a number must not disappear, a voicemail greeting or summary shouldn't block a number for all customers, and a repeated tool call must not book twice.

## After the review (main session)

- **1** fixed: `lib/webhookBody.ts`. The signature's form and the length are checked before the body is read, nothing is
  unpacked, 2 MB, 10 seconds, at most 60 bodies at once and 10 for one address.
- **2** fixed: the score is kept between 1 and 10; an answer without a number is refused.
- **3** fixed for the phrases listed, with a table as the test, in Spanish too. They now also end a running call.
- **4** fixed: the attempt's number, then the one Vapi has. If there is none: 500 and a reported error.
- **5** changed as suggested: a summary, a voicemail call or a recorded menu marks only this customer's lead. For the lawyer
  to confirm.
- **6** fixed: one booking for each call and one at a time for each organisation; asked again, the answer is the same. The
  calendar gets 5 seconds, and a note isn't written twice.
- **7, 8, 9, 11, 13, 14** fixed. Also found: a noted fact had the author "system", who doesn't exist, so the database
  refused every one. The author is now the organisation's first user.
- **10** is in CAL-199 and CAL-202, **12** in CAL-203.
