# CAL-093 and CAL-089: security review

Branch `cal-093-opt-out-numbers`, top commit d9a6ef0 only (parent 7e497fe is CAL-070 PR 1, reviewed separately). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-093-opt-out-numbers.md`

**Verdict: PASS WITH NOTES.** The commit makes calling safer and can merge. In my runs it dialled nobody the old code refused. By design (CAL-089) there is one such case: a lead with consent is now called even if another lead with the same number has none.
It does not finish the job: findings 1 to 6 are ways a person who opted out, or never consented, can still be called. They are older than this commit and have no backlog row of their own; CAL-093 mentions only that a failed save is just logged. File them before go-live.

## What now works (run, old and new code side by side)
- After a spoken stop, the same number typed as `(415) 555-0101`, `415.555.0101`, `1-415-555-0101`, `4155550101`, `+1 415 555 0101` or `415-555-0101 mobile` is refused, for the same organisation and for others. The old code dialled most of these.
- If only the lead is marked, another lead in that organisation with the same number is refused, also when the marked lead was deleted. Other organisations are not affected by that mark.
- A lead id from another organisation gives 404. A deleted lead is not called. A failed opt-out lookup gives 500 and no call.

## Findings older than this change
**1. High: spoken opt-outs probably never reach us.** `services/calling-service/src/services/vapiClient.ts:138-152`.
The request that starts a call does not set `serverMessages`. Vapi's published API description lists the default messages, and `transcript` is not one of them. Our opt-out code runs only on `transcript` events (`routes/webhook.ts:76`), and the end-of-call handler saves no opt-out. `docs/history/CLAUDE_FULL_2026-11.md:1075` says this setting is required.
So a person says "stop calling", nothing is saved, and the next campaign calls again. We send the assistant settings with each call, so they have to be set there; a phone number has no such setting. I read the request body in my run and Vapi's description; I made no real call.
Also, `callSignals.ts:80` ends the call through `/call/{id}/control`, which is not in Vapi's description. It gives a control address per call instead.
Fix: ask for final transcripts, also scan the end-of-call transcript for opt-outs, use the control address, and confirm with one real test call.

**2. High: a spoken stop during a demo call is lost (run).** `services/calling-service/src/routes/demo.ts:123-157`.
The call record is written after the call ends, so `loadContext` (`callSignals.ts:138`) finds nothing and drops the event. In my run the webhook answered 200, nothing was saved, and a second demo call was dialled. Fix: write the call record as soon as the call starts.

**3. High: a demo call creates consent that outreach then uses (run).** `routes/demo.ts:111`, `routes/internal.ts:379`.
A demo saves a lead with `consentGiven: true` for any number a tenant types, before any check. Outreach picks the first lead with the same typed number. In my run outreach was refused, a demo was then refused by the do-not-call list, that entry was removed, and outreach dialled using the demo's consent.
This is also what is left of CAL-089: with two leads for one number, outreach may read the wrong one, though `OutreachRecipient.leadId` exists. By reading only: demo leads can also be scheduled for follow-up calls.
Fix: keep demo consent for that one call, and use the recipient's own lead.

**4. High: the opt-out is saved last, and failures are hidden (run).** `services/callSignals.ts:172-205`.
The signal row and the call to Vapi (up to 5 seconds) come first. When saving the signal failed, neither the list nor the lead was updated and the next call was dialled. The webhook has already answered 200, so nothing retries. If saving to the list fails there is only a warning; if marking the lead fails there is no log at all.
Fix: save the opt-out first, and answer with an error if both saves fail.

**5. Medium: the organisation's own lists can miss (run).**
- `routes/compliance.ts:38` and `:151` accept `0014155550101`, `+1 415 555 0101 ext 5`, `415-555-0101 x5`, `+44 (0)20 7946 0958`, `00442079460958` and `020 7946 0958` with a success answer, but save them in a form that never matches. The number was still dialled each time. Refuse or correct them, and count them as skipped in an import.
- The Blacklist page is not checked before a dial. Only starting a campaign checks it, by exact typed text (`services/campaign-service/src/routes/campaigns.ts:305-323`). Follow-ups, outreach and demos do not. A blacklisted number was dialled. The privacy page (`frontend/src/app/privacy/page.tsx:140`) says it is checked before calls.

**6. Medium: some typed numbers still get past an opt-out (run).** `services/vapi.ts:132`, `compliance/numberPolicy.ts:37`.
After a stop on the plain number, `+1 (415) 555-0101 ext 5` was dialled as `+141555501015`, `+44 (0)20 7946 0958` as `+4402079460958`, and `+1 415 555` with full-width last digits as `+1415555`. The reverse also misses. I don't know if a carrier connects these.
Campaign import strips a leading `+1`, so the extension case comes from demos and outreach. Fix: allow `+1` numbers only with exactly 10 more digits, and handle the zero after a country code (Italy keeps it).

**7. Low: an opt-out between the check and the dial is missed (run with the gap held open).** `services/vapi.ts:302-335`. Quota and key reads sit in between, normally a very short time. Fix: check again just before `createCall`.

**8. Low: full phone numbers in logs and traces.** `services/vapi.ts:315` logs `leadPhone` for sandbox calls, and the log filter doesn't cover that name (seen in my run). `vapiClient.ts:135` puts the number in the trace (read). Use the last four digits.

## Added by this change
**9. Low: an undefined lead id is not refused (run).** `services/vapi.ts:252`. Prisma ignores an undefined filter, so consent is read from any lead in the organisation. Calling `initiateCall` with `undefined` dialled an unrelated number. All three callers pass a real id today. `preflight` also doesn't check that the number belongs to the lead. Fix: refuse an empty id, and compare the number with the lead's.

**10. Low: tests miss half the breaks.** 20 single breaks in a copy: 11 caught, 9 missed. Two of the nine are covered by a second check, so I broke both copies, and those were missed too. Not caught:
- in the raw query, removing the organisation, `doNotCall` or digit comparison, or skipping deleted leads: the database is faked, so the SQL never runs;
- a wrong lead id from the call, demo or outreach route (outreach was one of three extra breaks);
- not marking the lead after a spoken stop;
- ignoring the organisation's do-not-call list completely.

The plan's "six deliberate breaks each fail a test" can be true, but it doesn't cover these. A test on a real Postgres would.

**11. Low: `expiresAt: null` keeps the old source.** `services/callSignals.ts:108`. Only the matching entry changes (run). An entry with a future date becomes permanent, which is right for an opt-out. But it still says, for example, `ftc`, so a later clean-up of that source would delete a person's request. No such clean-up exists today. Record the opt-out as the source.

## Questions from the request
- **Dialling paths (read).** `createCall` has one caller, `initiateCall`, and it always runs `preflight`. Its callers are `/internal/call`, `/internal/outreach-call` and the demo route. All pass the lead they loaded or created, with the same number. The demo takes the organisation from the login. The internal routes take it from the calling service and are open if `INTERNAL_SERVICE_TOKEN` is not set (`middleware/internalAuth.ts:16`); the gateway does not expose them.
- **Raw query.** Parameterised and limited to the organisation. False matches: `+4155550101` (Switzerland) and `4155550101` block each other within one organisation. That errs on the safe side.
- **Cost.** 600,000 leads, 300,000 in one organisation: 10 to 46 ms with 12,000 opt-outs in total, 291 ms with 156,000. It reads every organisation's opt-outs through the `doNotCall` index. Fine for now.
- **Three number formatters.** `lib/phone.ts` and the two in `vapi.ts` gave the same result on 3 million random inputs. Keep one copy anyway.
- **Other writers (read).** Platform `dnc.ts` accepts only E.164. Campaign import stores 10 digits, which match. crm-service and notification-service don't write phone opt-outs; an email unsubscribe stops calls only in outreach sequences with `stopOnReply`.
- **Error logs.** A failed opt-out query logs and returns Prisma's text without the number or organisation (run).
- **CAL-095.** True that nothing records consent: only `demo.ts:111` sets `consentGiven`, and nothing sets the time, source or address (search of services, shared, frontend and scripts). Not true that every outreach call is refused; see finding 3. Correct the row. The website says "Consent logging built in" (`frontend/src/components/marketing/Compliance.tsx:9`, `FAQ.tsx:18`).
- The plan names CAL-090, which has no backlog row on this branch.

## How I checked
- **Ran:** calling-service tests (129 pass) and typecheck; old and new service on a temporary Postgres 17 built from the Prisma schema, with a fake Vapi and signed webhooks; 23 deliberate breaks; query timing; formatter comparison.
- **Not checked:** real Vapi or carrier behaviour, the campaign and outreach workers running, compact bundles, the frontend, existing data, calling hours, spending cap, and CAL-070 itself.
- No migration, dependency or CLAUDE.md §7 file in the commit.

## Summary
This commit fixes what it set out to fix for normal US number formats and is safe to merge. Before real calls, the bigger problem is that a spoken "stop" probably never arrives from Vapi, is lost in demo calls, and can fail without a retry; and a demo call can stand in for consent. File findings 1 to 6 as go-live blockers, and correct CAL-095.

## Re-review
HEAD e255d1f, calling-service changes since d9a6ef0 (e2bfdbf and the tests in the merge). CAL-070 not reviewed. Line numbers in this section are from e255d1f. Reviewer: security-reviewer · 2026-12-25

**Verdict: PASS WITH NOTES.** Findings 2, 4, 8 and 9 are closed. Finding 3 is closed for outreach but not for follow-up calls (R1). The new code opens no new way to call someone who opted out. Fix R2 and R3 here, since this change caused them; R1 and R5 need a fix or a backlog row before go-live.

### Earlier findings
| Finding | Result (run unless marked) |
|---|---|
| 2. Stop during a demo | Closed. List entry saved and lead marked during the call. A second demo to the same number, typed differently, is refused. One small gap: R4 |
| 3. Demo consent reused | Outreach closed: refused after a demo, and still calls a consented lead from another campaign. Follow-ups open: R1 |
| 4. Opt-out saved last | Closed. I made the signal, the list, the lead and the end-call request fail one at a time; the next call was refused each time. If the list fails, other organisations can still call. If both saves fail, only two warnings are logged and Vapi still gets 200 |
| 8. Numbers in logs and traces | Closed. The sandbox log no longer has the number (read, and a test); the trace doesn't either (read) |
| 9. Missing lead id, wrong number | Closed. Both refused, no call |

Findings 5, 6, 7 and 11 are filed as CAL-097, finding 1 as CAL-096. CAL-096 leaves out the end-call address (`callSignals.ts:80`), so add it. CAL-088 says Vapi's webhook gets 401 in production today, so none of the spoken opt-out code works there until CAL-088 and CAL-096 are done.

### Findings
**R1. Medium, older: a demo's assumed consent still allows follow-up calls (run).** `services/campaign-service/src/routes/campaigns.ts:469`, `services/calling-service/src/routes/internal.ts:170`.
With a demo lead due for a retry (I set the date in the database), `POST /api/campaigns/<demo campaign>/followups` dialled it. A tenant can set that date through `schedule-followup`. By reading, cancelling the demo campaign and starting it again also calls its leads that are `NEW` or `PENDING_RETRY`.
Opt-outs still block these calls; missing consent doesn't. Fix: refuse leads of the `__DEMO__` campaign in `/internal/call`, as outreach now does.

**R2. Medium, added here: the webhook now treats demos as campaign calls.** `demo.ts:123`, `routes/webhook.ts:168`.
Before, the end-of-call webhook found no record for a demo and stopped. Now it queues `callCompleted` (run). In my run that worker turned an unanswered demo's lead from `CALLED` into `PENDING_RETRY`, which feeds R1.
By reading: an answered demo is scored by Gemini twice, can email the admin a "qualified lead", and the assistant's tools, such as booking a meeting, now work during a demo. Fix: for a demo lead, store the result and skip the queued job. Decide whether the tools should work.

**R3. Low, added here: the demo's last write can damage the record, and a timeout leaves two (run).**
- `demo.ts:168-176` overwrites what the webhook saved. When the poll had fewer fields, the summary became "Call did not complete.", the cost became empty and the duration 0. Fix: only write fields the poll returned.
- `vapi.ts:446` returns no call id after a timeout, so the demo adds a second row. Real calls: one row `FAILED`, the first `IN_PROGRESS` until the webhook arrives. Sandbox demos always time out, so each one leaves two rows, and the trial cap counts both. Fix: return the call id.

**R4. Low: a stop heard before the call record exists is dropped without a log (run).** `callSignals.ts:138`. The gap is one database write after Vapi answers. The same gap exists for campaign and outreach calls. Fix: with no record, save the number from the signed event, and log it.

**R5. High for availability, older, not an opt-out problem: one sandbox demo can block everyone's calls (run, with waits shortened 100 times).** `vapi.ts:429-451`, `vapiClient.ts:18`.
The demo asks Vapi about a made-up call id. After 5 errors the shared circuit breaker opens, and another organisation's real call was refused with "circuit open". It polls for about 6 minutes, and new organisations start in sandbox mode. It assumes Vapi answers an unknown id with an error. Not in the backlog. Fix: don't ask Vapi about `sandbox_` ids.

### Your other questions
- **Repeating stub lead (run):** three outreach attempts made one stub. A new one is made only if the old one was deleted.
- **Demo that ends before the row exists (read):** the webhook answers "unknown" and the demo's own write saves the result. If the first insert fails, the demo still finishes with one correct row (run).
- **Stuck in progress (run):** after a timeout, or when the organisation is closed during the call, the row stays `IN_PROGRESS` until the end webhook, which then closed it without storing words. If that webhook never comes, it stays.
- **Trial cap (run, cap 3):** three demos called, the fourth refused, one row each. Only timeouts count twice (R3).
- **Phone changed between queueing and dialling (run):** the route reads the lead again and dials the new number using the lead's old consent. No route edits a lead's phone today (search). If one is added, it must clear consent. A change after the route has read the lead is refused.

### Tests
All 247 calling-service tests and the typecheck pass. Of 23 breaks in a copy, 15 were caught and 8 missed. One of the 15, ending the call an extra time before saving, wasn't a fair test of the order, so I also moved that step; that is one of the 8. The wrong lead id, demo record, outreach, lead mark and organisation list are now covered. Missed:
- the raw query's organisation limit, digit comparison and deleted leads. The new fake answers in place of the SQL, so its passing cases don't test the SQL. CAL-097 covers this;
- ending the call before the opt-out is saved: the order test compares only with the signal row (`optOutNumbers.test.ts`);
- the phone number put back in the trace, and the failed lead update not logged;
- the lead's own mark in `vapi.ts:259`, and one of the two organisation list checks. A second check covers each, so these two are harmless.

### How I checked
- **Ran:** the scenarios above on a temporary Postgres 17 with a fake Vapi and signed webhooks, the real call-completed worker function and the real follow-up route; the tests; the breaks.
- **Not checked:** real Vapi, Redis and queues, compact bundles, the frontend, and CAL-070.

## Final check
Commit e192fb7 only. Reviewer: security-reviewer · 2026-12-25

**Verdict: PASS WITH NOTES.** R1, R2, R4 and R5 are closed. R3 is closed except for one rare case (F1, Low). I found no new way to call someone who opted out or never consented. Ready to merge from my side.

| Finding | Result (run unless marked) |
|---|---|
| R1 | Closed. The follow-up route made no call for a due demo lead, and `/internal/call` answers 451, also when the demo campaign was deleted |
| R2 | Closed. An unanswered demo saved its record, queued no job, and its lead stayed `CALLED`. No push or embedding, and tools do nothing (new tests; breaking each fails them) |
| R3 | One row after a timeout, and a late end webhook corrects it. The webhook's summary, cost and duration survive a poll with fewer fields. See F1 |
| R4 | Closed. A stop sent before the record exists reaches the list, and a second demo is refused |
| R5 | Closed. A sandbox demo finished with one row and no request to Vapi, and another organisation's call then went through |

**F1. Low, added here: a poll timeout can overwrite a finished call.** `services/calling-service/src/services/vapi.ts:465-470`, `routes/demo.ts:168-177`.
If the webhook has saved the result but every read from Vapi fails, the record becomes `FAILED`, 300 seconds, with "Timeout waiting for call to end." in place of the real transcript (run). Before, this made a second row and kept the first. Opt-outs are not affected.
Fix: after a timeout, update the row only if it is still `IN_PROGRESS`. This can be a backlog row.

### Questions
- **Can anything but a signed event trigger R4?** No. `handleTranscriptTurn` has one caller, after the signature check. A wrong or missing signature gave 401, with nothing listed and no call ended (run). A signed event with a badly formed number ends the call and lists nothing.
  Any call in our Vapi account that this database doesn't know now counts, such as one from a test system sharing the account. It lists the number for all organisations. That errs on the safe side, but use separate Vapi accounts.
- **Can a tenant use the name `__DEMO__`?** Yes: `POST /api/campaigns` accepts any name (`services/campaign-service/src/routes/campaigns.ts:83`, run). It gains nothing. Leads in it are refused by `/internal/call` and not reused by outreach, so there are no hidden calls. The demo page then uses that campaign and still checks opt-outs. The tenant only blocks its own calls. Reserving names that start with `__` would be tidier.
- **Rename a campaign or move leads?** No route does either (code search). If one is added, it must refuse `__DEMO__` both ways, because demo leads carry assumed consent. A flag on the lead would be safer than a campaign name; consider it in CAL-095.

### How I checked
- **Ran:** 263 calling-service tests and the typecheck pass. 12 deliberate breaks, one or more per fix, were all caught. The scenarios ran on a temporary Postgres 17 with a fake Vapi, signed webhooks and the real follow-up route.
- **Not checked:** real Vapi, Redis and queues, compact bundles, the frontend. CAL-088, CAL-095, CAL-096 and CAL-097 remain before go-live.
