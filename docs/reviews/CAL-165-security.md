# CAL-165 — security review

Commit bb16594 on `cal-165-call-outcome`, on top of CAL-081 (reviewed separately). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-165-call-outcome.md`.

**Verdict:** FAIL, for one new problem with a small fix (finding 1).

People who ask us to stop in words the new list doesn't know used to be stopped by accident. Now they stay in the sequence and get the next call or email. The rest does what the plan says: refusals no longer count as bookings, a booking is counted once, and an opt-out, reply or bounce is never overwritten.
No off-limits file, migration or dependency is changed.

## Findings
**1. Medium (run): clear requests to stop are judged `OTHER`, and the sequence goes on.** `services/calling-service/src/lib/callOutcome.ts:8-9`
The old code searched the whole transcript, our assistant's lines included, for "demo", "book" or "meet". Almost any sales call has one, so almost everyone was stopped as "booked". Ignoring the assistant's lines is right, but `OPT_OUT` now has to catch the requests itself, and it is too short.

| Call, sent through the webhook without a summary | Before | Now |
|---|---|---|
| "Can I book you a demo?" / "Take my number off your list." | `BOOKED`, stops | `OTHER`, goes on |
| Same question / "Quit calling me." | `BOOKED`, stops | `OTHER`, goes on |
| Same question / "Please leave me alone." | `BOOKED`, stops | `OTHER`, goes on |
| "Hi, is this Joe?" / "dont call me again" (no apostrophe) | `NOT_INTERESTED`, stops | `OTHER`, goes on |

"Stops" in the first three rows holds for sequences that stop on a booking, which is the default. The last row stopped in every sequence.
Also missed: "stop phoning / bothering me", "stop all calls", "no more calls", "lose / delete my number", "get me off your list", "opt out", "don't ever call me", "please don't keep calling", and "stop" and "calling" on two lines. Missed in summaries: "asked to be removed from the calling list", "requested no further calls", "asked the AI not to call again", "asked to stop receiving calls", "does not want to be contacted", "opted out".
*Scenario:* the person says "take my number off your list". Live opt-outs probably don't reach us (CAL-096), so nothing else records it, and the next step calls or emails them. The plan's criterion 1 says requests to stop are recognised. CAL-096 is to reuse this list for the do-not-call entry, so its gaps would carry over.
Nobody is affected today: the product isn't live, consent is never recorded (CAL-095) and Vapi's webhooks don't get through (CAL-088).
*Fix:* widen `OPT_OUT`, at least `don'?t`, `\s+` between words, and the phrases above, each as a test. A quick draft of mine caught 24 of 26 such phrases and passed the existing `callOutcome` tests. It also stopped "let's get this going", so tie "take", "get" and "remove" to "off", "number" or "list".

**2. Low (run): a failed database read stops the recipient for good.** `services/notification-service/src/workers/outreachOrchestratorWorker.ts:120`
calling-service answers 451 `dnc_blocked` for every compliance refusal, not only for a list. If the do-not-call read fails, the answer is the same (`compliance_check_failed:platform_dnc`). By reading, so are an invalid or premium number and a country the plan doesn't allow.
*Scenario:* the database fails for a moment during a tick. The recipients being called are `STOPPED`, and nothing in the product starts them again. No one is called wrongly.
*Fix:* answer 503 for `compliance_check_failed`, so it is asked again. Correct the comment for the other cases.

**3. Low (run): someone marked do-not-call on their lead is not stopped.** `services/calling-service/src/services/vapi.ts:235-237`, `outreachOrchestratorWorker.ts:120`
An opt-out stored on the lead (`doNotCall`) is answered with `consent_required`, so the recipient is asked again every 5 minutes. No call is made while the mark stands. The plan accepts this for missing consent, but criterion 4 stops people on a do-not-call list, and this is the same thing to them.
*Fix:* answer `dnc_blocked` when the reason is `DO_NOT_CALL`. The campaign worker reads the same field and would then store `SKIPPED_DNC`, which is also more accurate; an existing test (`orgClosedDial.test.ts`) expects the old answer.

**4. Low (run): some refusals are still judged as interest.** `callOutcome.ts:10-13`
"I don't want a demo", "not looking to book a demo", "not, uh, interested", "I don't think we'd be interested"; in summaries "refused to book a meeting", "expressed disinterest", "The AI called to offer a demo. The user hung up." None counts as a booking. By default the person is stopped, so this only makes the prompt statistics too good. In a sequence that doesn't stop on a booking they get the next step, as before.
*Fix:* add "don't want", "not looking", "refused", "disinterest", and allow a comma after "not".

**5. Low (run): other transcript formats lose the person's words.** `callOutcome.ts:19-29`, `services/calling-service/src/routes/webhook.ts` (transcript stored as JSON)
- Labels such as `Human:`, `Caller:`, `Lead:` or `User (Bob):` count as part of the assistant's turn. "Stop calling me" after `Human:` gives `OTHER`.
- In an array stored as JSON, a line break becomes `\n` as two characters, so "ok⏎remove me" isn't found. Our assistant's words count too.

I know of no case where Vapi sends these; the code expects `AI:` and `User:`.
*Fix:* drop only lines labelled as ours, and count every other label as the person. For an array, read the roles.

**6. Low (run): four changes that break the code pass the tests.**

| Change that no test noticed | Matters? |
|---|---|
| A failed booking lookup is ignored instead of answered with 500 | Yes: a booking would be lost silently |
| Prompt statistics: everyone counts as qualified | Yes: criterion 5 has no test |
| Prompt statistics: refusals not passed on | Yes, same |
| Cancelled bookings count as booked | A little |

A fifth, the wrong audit action for the trial limit, matters little.
*Fix:* one test for the failed lookup and one for the values given to `attributePromptOutcome`.

## Answers to the questions
**1. Refusals.** Never as a booking: `BOOKED` needs a real `CalendarBooking`. As interest, yes: finding 4. An opt-out can be missed: finding 1. Nothing is slow: 15 hostile inputs of about 200,000 characters, given as both summary and transcript, took at most 13 ms.

**2. Who is contacted now and wasn't before.**
- *Real regression:* people who asked to stop in words the list doesn't know (finding 1).
- *Only a wrong stop before:* people who said nothing for or against ("What is this?") after our assistant said "demo". They now get the next step, as the sequence intends.
- *Fewer contacts than before:* refusals in sequences that don't stop on a booking, calls refused for good, and do-not-call lists. Consent, do-not-call and quota checks before a dial are unchanged.

**3. Booking lookup.** Scoped by the organisation of the call's own lead and by the call id; removing either is caught. If it fails, the webhook answers 500 before anything is written, the outreach tag stays, and a second delivery works (*run*). That Vapi sends it again is assumed, not checked. A redelivered report with a summary no longer finds the tag, so it isn't posted twice; without a summary it is posted again and counted once. For an organisation being deleted the lookup isn't reached (*run*). For a demo call it runs, finds nothing of others and changes nothing (*read*).

**4. `outreachInternal.ts`.** On real Postgres: 50 rounds of 20 `BOOKED` reports at once each counted 1. In 200 rounds of an opt-out against three results at once, the opt-out always stayed. A refusal that arrived while the worker waited for its answer also stayed, with no second dial. If the process dies between the status and the count, the count is one short; that is acceptable. The recipient is still found by id alone, from our own tag; internal routes without a login are CAL-082.

**5. Worker.** 422 stops, and Vapi's 401, 402, 403 and 429 don't come back as 422, so a problem with our account stops nobody. Vapi's 400 and 404 do, so a bad setting on our side could stop a list one by one (*read*). 451 does what the plan says except for findings 2 and 3. The trial limit holds for the rest of the tick and afterwards: 11 due recipients in two sequences gave 2 requests, both sequences were paused with an audit row, and nothing started after the "upgrade" (*run*). Other sequences of the organisation are each asked once.

**6. Logs.** No personal data in the new lines, only ids, result and status code. The webhook's older line that logs `err.message` now also covers the new lookup, whose text could quote only an organisation and a call id.

**7. Tests.** 30 changes tried: 25 caught, 5 not (finding 6).

## What I ran
In a copy, now deleted, without installs or outside requests:
- All tests of calling-service (487) and notification-service (1294) pass, and both type checks are clean.
- About 80 user phrases and summaries and 20 transcript formats, old rules against new.
- The old and the new webhook with the same signed reports.
- The real route and worker on my own Postgres 17, now stopped. The `vector` extension was missing there, so one unrelated table was too.

## Not checked
- What Vapi really sends, and whether it repeats a report after a 500.
- The other services' tests, the restart harness, CI and the frontend.
- The CAL-081 commits below this one.

## Summary for the human
The commit fixes what it set out to fix: a "no" is no longer counted as a booking, and refused calls aren't repeated for ever. But the old mistake also stopped nearly everyone after one call, including people who said "take my number off your list" or "quit calling me". The new word list doesn't know those phrases, so these people would be contacted again. Widen the list and add the phrases as tests before the merge; that is a small change. Nobody is affected today, because the product isn't live. The other points are minor and can be fixed here or go to the backlog.

## After the review (main session, 2026-12-25)
- **1: fixed.** `OPT_OUT` covers every phrase in the review, each with a test, and ordinary sentences that must not match have tests too. It is exported for CAL-096.
- **2: fixed.** An unread do-not-call list answers 503 `compliance_check_failed` on both call routes; campaigns and outreach ask again later.
- **3: fixed.** A lead marked `doNotCall` answers `dnc_blocked`; a campaign then stores `SKIPPED_DNC`.
- **4 and 5: fixed**, except a summary that only tells what our assistant offered.
- **6: tests added** for all five.
- Accepted: Vapi's 400 and 404 stop a recipient, although the cause could be a setting of ours.

## Re-review
Commit 1f2a01e only. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Findings 1 to 6 are fixed: every phrase from the review is recognised, an unread list no longer stops anyone for good, and nobody is dialled past one. The wider word list now also matches some ordinary sentences. That errs on the safe side today, but R1 must be fixed before CAL-096 uses `OPT_OUT` for the do-not-call list.

**R1. Low now, Medium with CAL-096 (run): ordinary sentences count as an opt-out, even over a real booking.** `services/calling-service/src/lib/callOutcome.ts:9-29`
- "I don't have your email, can you book me in", "I did not get your email", "I'm not getting your emails"
- "It'll take me a minute, but yes, book it" (`take me` without "off")
- "You're not bothering me, go ahead", "why not call me tomorrow", "forget the details, just book me"

*Scenario now:* the call books a meeting, but the result is `NOT_INTERESTED`: the recipient is `STOPPED`, and the booking is missing from the count and the prompt statistics. The meeting itself stays. *With CAL-096:* the customer's own prospect would go on the do-not-call list, which `callSignals.ts` writes for the whole platform.
*Fix:* ask for "off" or "out" after "take me/us"; drop "have", "get" and "getting" before "your"; leave out "not bothering", "why not" and "forget the details". Add these sentences as tests.

**R2. Low (run): some requests to stop are still missed.** Same lines.
- *Spoken:* "please stop", "I asked you to stop", "stop trying to call me", "stop fucking calling me", "stop dialing", "stop reaching out", "you can't / shouldn't call me", "don't send me emails", "never want to hear from you again", "take that number off the list", "delete me", "no sales calls", "I withdraw consent"
- *In a summary:* "requested to be taken off the list", "asked for their number to be removed", "told the AI to stop", "asked to be left alone"

A word list will never be complete, and the plan accepts that unclear answers go on. These aren't unclear, though, so add them here or with CAL-096, before go-live.

**R3. Low (run): some interest counts as a refusal.** "Why not, I'm interested", "I don't care which day, book me in", "I don't want to miss it", "Don't hang up, I'm interested". By default the person was stopped anyway; in a sequence that doesn't stop on a booking they now are too. A real booking still wins. Can stay.

**R4. Low (run): an array of plain strings loses its words** (`["User: stop calling me"]` gives `OTHER`), `callOutcome.ts:50-65`. I know of no such format from Vapi. Can stay.

### Answers
1. **Word list.** Missed: R2. Wrongly matched: R1 and R3. Speed: about 60 hostile inputs of 200,000 characters or more, as summary and transcript together, took at most 11 ms. The optional words are limited to six and can't be split in two ways, so they don't multiply.
2. **503 `compliance_check_failed`.** It never dials: calling-service refuses before the claim and the charge. The campaign worker leaves the lead as it is, goes on, and tries the round again after 30 seconds (*run* with this answer). By reading: after 20 rounds in a row without any lead handled, the campaign is `STOPPED` with its leads untouched, and the customer starts it again. A follow-up run skips the lead. Outreach asks again after 5 minutes (tested).
3. **`dnc_blocked` for `doNotCall`.** Nothing depended on the old answer. Campaigns now store `SKIPPED_DNC`, `BLOCKED_DNC` and `CALL_BLOCKED_DNC`, which is what happened. The demo route treats both errors alike, and the frontend reads neither. The check still comes before consent and before any dial.

### What I ran
In a copy, now deleted: calling-service 537, notification-service 1295 and campaign-service 211 tests pass, and the three type checks are clean. About 110 requests to stop and 33 ordinary sentences. Removing either 503, or the filter for our own lines, is caught. Removing the lead's own `doNotCall` check isn't, but the query beside it finds the same lead.
One CAL-081 test failed once in several runs and passed otherwise: "puts at most 500 leads in a run" (`repeatOnRestart.test.ts:771`). It reads the clock for each of its 501 leads, so their order can change. Take the time once.

Not run: the root tests, the restart harness and CI. Still open from before: what Vapi really sends.

### After the re-review (main session, 2026-12-25)
- **R1 and R2: fixed**, each sentence with a test, except "stop" followed by other words we don't know.
- **R3 and R4:** left as they are. The unstable CAL-081 test reads the clock once now.
