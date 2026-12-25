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
