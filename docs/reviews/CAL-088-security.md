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

## Re-review

Commit `7dd417b`, against `a6fb4b7`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** FAIL

Only R1 has to be fixed before merging; it is a small change. All other earlier findings are closed or filed, apart from what is left as R2 to R7.

### Earlier findings

| | State |
|---|---|
| 1 memory | **Partly.** *Run:* 300 connections with held-back bodies, plain or chunked, with none, one or many addresses, peak at 235 MB; gzip gets 415. Places always come back, also when connections close early. Tiny chunks still get through: R1. Shutting Vapi out: R2 |
| 2 score | Closed. 80 becomes 10; no number is refused, and isn't asked for again |
| 3 phrases | Closed for the phrases I listed. Of my 61, 8 are still missed: "You can't be calling this number", "End these calls", "Scrub my number", "I don't accept calls like this", "cancel my subscription to these calls", "Knock it off", "no more", "No llames". Add the first four |
| 4 number | Closed. Without any number: 500 and nothing else. One gap: R6 |
| 5 shared list | Closed for the final report, still for the lawyer to confirm. Live turns: R4 |
| 6 booking | Closed. *Run on a private Postgres:* the same request 20 times at once made one booking, and 29 calls for one slot made one. Another organisation isn't held up |
| 7 error texts | Closed |
| 8 what a caller can write | Closed |
| 9, 13, 14 | Closed |
| 10, 12 | Filed (CAL-199, CAL-202, CAL-203) |
| 11 labels | Closed for what I reported; side effect in R5 |

**Through edge** (*run*): 401 and 503 arrive as they are. A body dropped after 10 seconds becomes 504, a packed one 500. If the sender is still sending, it may see a closed connection instead of 413 or 503. Vapi can send again after a 503 or 504 with the retries from the setup steps.
**Slow patterns** (*run*): none. 34 kinds of 2 MB input each took under 0.4 seconds.

### New

**R1. High, before merging: one connection can still fill `io`'s memory.** `services/calling-service/src/lib/webhookBody.ts:13,52`.
The parser keeps every piece of the body as its own object until the end, so many tiny pieces cost far more than the 2 MB that is counted.
*Run through edge:* one connection sent a body in 1-byte chunks, 11 MB in all, and `io` reached 773 MB (limit 512 MB). Straight to `io`: 16-byte chunks on 10 connections 547 MB, 100-byte chunks on 60 connections 631 MB.
Caddy stands in front in production and probably joins small chunks, but I couldn't run it, and the protection shouldn't depend on it.
*Fix:* copy each piece into one growing buffer instead of `express.raw`. I tried this in a copy: the same four floods peaked at 88 to 230 MB. Add a test with tiny chunks.

**R2. Medium, before the first real call: a few addresses can keep Vapi out.** `webhookBody.ts:34`. *Run.*
Six addresses holding 10 slow bodies each take all 60 places, and Vapi gets 503. Renewed every 10 seconds, this stays far below the rate limit, and one IPv6 network has addresses enough. If it lasts longer than Vapi's retries, opt-outs are lost. Vapi can also hit the limit itself: of 100 reports of 1.5 MB sent at once from one address, 68 got 503. Bursts of small messages passed.
*Fix:* remember addresses that have sent a valid signature, and give them their own places, for example 40, without the limit of 10.

**R3. Medium, before the first real call: ordinary sales talk now ends the call and blocks the number for every customer.** `services/calling-service/src/services/callSignals.ts:282`, `lib/callOutcome.ts:35-45`. *Run with the patterns.*
The wide list was made to judge finished calls and now also acts live. These count as opt-outs: "We don't email quotes, we mail them", "Can customers opt out?", "Do your emails let people unsubscribe?", "Does it block your number?", "I'm not calling to complain, go on", "No call me back tomorrow", "I said stop by on Tuesday", "I shouldn't call it a problem", and "No me llamo Juan" (my name isn't Juan).
"We don't call it a CRM" and "Are you a robot?" already did so before this branch.
*Fix:* exclude "call it / this / that / the shots", questions with "customers" or "people", "stop by", and "me llamo". Let the wide list end a live call only if the sentence is about the speaker ("me", "us", "my number", "this number") or is just "stop". The final report still catches the rest. Which mistakes are acceptable is for Kavinda to decide.

**R4. Medium, legal, before the first real call: a real opt-out is ignored live if it mentions a message.** `callSignals.ts:154,259`. *Run with the patterns.*
"Please don't call me again and don't leave a message" is taken for a recording. The call goes on, and the final report marks only this customer's lead, not the shared list. The other way round, a greeting in a turn without such words ("this is an emergency line, don't text") still reaches the shared list live.
*Fix:* take a turn as a recording only if it has "press" with a digit, "after the tone", or a greeting such as "you've reached", and never if it says "call me", "calling me" or "my number".

**R5. Low, later: a line of our assistant can count as the person's.** `callOutcome.ts:71,99`. *Run.* "AI: We have two options.\nMonday: call at three, or you can unsubscribe" is an opt-out by the person. The other way round, "JOHN:", "Speaker 1:" and lower-case labels on one line are still read as ours. We don't set speaker names, so neither should happen often. Treat an unknown label as the person only if it isn't a weekday or a word such as "Note" or "Important".

**R6. Low, before the first real call: one failure isn't reported.** `callSignals.ts:163-170,207`. *Read.* If the attempt can't be read or Vapi doesn't answer, `dialledNumber` throws before `reportError`. Vapi still gets 500, but after its last try nobody is alerted. Catch the error and go on without a number.

**R7. Low, later: a fact sent twice at the same moment is noted twice.** `services/calling-service/src/services/callTools.ts:608`. *Run on Postgres.* One after the other makes one note.

**Tests:** 13 changes tried, 8 caught. Three gaps matter: the booking lock removed, the first instead of the last `x-forwarded-for` address (which a stranger could choose without Caddy), and menus acted on live. The other two change nothing, because the body parser does the same.

**Not checked:** Caddy, a real call, and Vapi's real retry timing.

### Summary

Most of the fixes hold: bookings, scores, error texts and the saved number work, on a real database where it matters. One gap in the memory protection remains and should be closed before merging, since a single connection could still stop `io` unless Caddy happens to prevent it. Before the first real call, Vapi needs its own places, and the rules for ending a live call need tuning both ways: they now react to normal sales talk, and miss an opt-out that mentions leaving a message.

### After the re-review (main session)

- **R1** fixed: each piece is copied into one growing buffer. 60 connections sending 1-byte chunks peak at 96 MB. Two tests.
- **R2** fixed: addresses that have sent a valid signature have 40 places of their own; strangers share 40, 10 for each.
- **R3** fixed: only a sentence that clearly asks *us* to stop ends a call and blocks the number for everybody. The wider
  list still marks this customer's lead from the final report. A question about robots still ends a call, as before.
- **R4** fixed, **R5** fixed for weekdays and words such as "Note", **R6** fixed. The four phrases are added.
- **R7** is in CAL-203. Tests added for the three gaps. The opt-out check on GitHub hung up the old way; corrected.

## Second re-review

Commit `fdc483a`, against `7dd417b`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** PASS WITH NOTES

Nothing blocks the merge. S1 and S2 should be fixed before the first real call.

| | State |
|---|---|
| R1 memory | Closed. *Run:* 60 connections with 1-byte chunks peak at 188 MB for the whole test process, and one through edge at 102 MB (773 MB before). The other floods by strangers stay under 330 MB in a process that ran them one after another |
| R2 places for Vapi | Closed, apart from S3. *Run:* with all 40 strangers' places taken, a known address gets 200, through edge too. A wrong signature or a made-up first address doesn't make a stranger known |
| R3 sales talk | Mostly closed, see S4 |
| R4 message or recording | Closed for the reported sentence, see S1 |
| R5 labels, R6 report | Closed |
| R7 | Filed (CAL-203) |

**The reader** (*run*): held-back, tiny, too large and early-closed bodies, 8 kinds of flood. All places came back each time. No crash, no unhandled rejection, no second answer. A body that doesn't arrive is dropped after 10.0 seconds and becomes 504 at edge. With both pools full the peak was 352 MB, but strangers can't fill Vapi's pool.

**The final report** (*run*): with an unclear opt-out the lead is already `DO_NOT_CALL` when the follow-up job is queued. If the lead can't be marked: 500 and no job.

**Slow patterns** (*run*): none; 35 kinds of 2 MB input took under 0.5 seconds each.

### New

**S1. Medium, legal, before the first real call: many clear opt-outs no longer end the call.** `services/calling-service/src/lib/callOutcome.ts:115`, `services/calling-service/src/services/callSignals.ts:154-156`. *Run.*
All my 61 phrases that are recognised still count as clear. But companies say "we", which isn't in `ABOUT_THEM`. These only mark the lead after the call: "We told you not to call", "We want to opt out", "We do not want to be contacted", "We'd rather you didn't call", "Do not text this phone", "Please do not contact this business", "Quit calling here every day", "He doesn't want to be called".
"Stop calling and don't leave a message" and "Take us off your list and don't leave a message" are still taken for recordings live.
*Scenario:* the person says "We told you not to call", and the assistant goes on selling. This customer won't call again, but the call goes on, and other customers may still call the number.
*Fix:* count as clear, whatever the subject: a sentence that starts with (please) stop, quit, never or don't, followed by call, contact or text; "to be called / contacted"; "told / asked you not to"; "we want to opt out"; "this phone / business / office / house". Treat nothing as a recording if it contains "stop calling", "take us off" or "remove us".

**S2. Low, before the first real call: on an unknown call, an unclear sentence blocks the number for every customer.** `callSignals.ts:196-203`. *Run:* "We don't email quotes, we mail them" on a call we have no record of put the number on the shared list. The rule "only this customer" is skipped if there is no lead. A summary does the same. Blocking is the safer mistake, but it goes against the comment above the function.
*Fix:* find the lead through `ContactAttempt` (by `vendorId`) and mark that one. If there is none, keep blocking and say so in the comment.

**S3. Low, later: known addresses are forgotten at a restart.** `services/calling-service/src/lib/webhookBody.ts:54`. *Run:* after a restart during an attack, Vapi got 503, because it is a stranger again until one message gets through. The same goes for an address Vapi hasn't used before. Vapi's retries help if the attack is short. Keep the addresses in Redis for a few days if this ever happens.
Of 100 large reports at once from a known address, 60 got 503. The retries in the setup steps cover that, so step 3 there is required, not optional.

**S4. Low, for Kavinda to decide: some ordinary sentences still end a call and block the number for everybody.** *Run:* "If I don't call you back by Friday try again", "Don't call before noon, call me at 3", "We don't text our customers", "I don't email much, but go ahead", "Can I opt out later if I sign up?", "I'm going to go away for two weeks", "Do you check the do not call list?", and "Are you a robot?". These are safe mistakes legally, but each loses a possible customer. A greeting such as "You've reached Bob. Please don't text me, leave a message after the tone" also counts as clear live.

**Tests:** 846 of 847 calling tests passed in my copy. The one that failed, "a body that doesn't arrive in 10 seconds", measures real time and allows only 1 second more; this computer paused processes during my runs. The time limit itself works. Allow more, or it will fail now and then on GitHub. Of 7 changes tried, 6 were caught. Not caught: recorded menus acted on live, because the two example sentences are no clear opt-out anyway. Use "This is Ann. Don't text our number again, press 2".

**Not checked:** Caddy, a real call, Vapi's real retries.

### Summary

The memory gap is closed, Vapi has its own places, and an unclear opt-out still protects the person from this customer's next call. This can be merged. Before the first real call, "we" sentences must end the call as "I" sentences do, since most of the people called answer for a company.

### After the second re-review (main session)

- **S1** fixed: the phrases listed, whatever the subject, and the two that mention a message.
- **S2** fixed: the lead is found through the attempt. With no record at all the shared list is used, and the comment says so.
- **S3** later (CAL-203); step 3 of the setup says why retries are needed. **S4** for Kavinda.
- The time test allows more, and the menu test uses the sentence suggested.
- One crash case failed on GitHub because io's own timer called before the test had saved the opt-out; it now sets up later.
