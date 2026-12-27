# CAL-090 — Every call keeps to calling hours

## Criteria
1. Campaign, follow-up, outreach and demo calls are dialled only within the calling hours of the number called. calling-service checks it, in the one place every call passes, before anything is claimed or charged.
2. The hours are the same for all of them: the area code's and those of the state stored for the lead, both if they differ; with neither, only when it is allowed from the west to the east coast; a state in two time zones needs both.
3. An opt-out, missing consent or an unreadable number is still the answer first, whatever the time.
4. An outreach step waits for the start of the next calling hours and is then made. No later step runs before it.
5. The demo page says that it is outside calling hours, and from when the number can be called.
6. A sandbox call dials nobody, so it works at any time.
7. Vapi's "over concurrency limit" doesn't mark a lead as failed: the call is made later. Nobody asks Vapi again for 30 seconds, then longer, up to five minutes. This never stops a campaign.

## Technical plan
- `services/campaign-service/src/lib/callWindow.ts` moves to `shared/src/callWindow.ts` unchanged; campaign-service passes it on.
- calling-service: `compliance/callingHours.ts`, called in `prepareDial`; answer `409 { error: "outside_calling_hours", nextAt }`.
- notification-service: the outreach worker takes `nextAt` as the recipient's next time.
- `vapiClient.ts`: a 400 that names concurrency is `unavailable`, not `rejected`.
- No migration, no setting, no dependency.

## Accepted
- Numbers outside North America get the hours of an unknown US number. Whether they may be called at all is CAL-173.
- The spend cap for every call came with CAL-069.
- Vapi doesn't document its answer above the limit of simultaneous calls. People report `400` with "Over Concurrency Limit." (support.vapi.ai/t/18774288/bad-request) and sometimes 429. Check it at the first test with real calls.

- A call checked seconds before closing time can ring just after it.
- Each refusal by Vapi still uses 50 cents of the customer's spend cap (not real money) until CAL-188 can give it back.

## Log
- 2026-12-26 main session: built on top of CAL-088 (PR #70).
