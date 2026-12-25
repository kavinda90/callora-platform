# CAL-093 and CAL-089: opt-outs and consent before a call

## Problem
- A spoken "stop calling" saved the lead's number as typed, but the check before a call looks it up in E.164.
- Consent was read from the first lead in the organisation with the same typed number, which could be a different lead.

## Change (calling-service only, no migration)
1. `callSignals.ts` saves the number in E.164. An expired entry blocks again.
2. `vapi.ts` `preflight` takes the id of the lead being called and reads consent from that lead, scoped to the organisation. No such lead: refused.
3. `hasOptedOut` refuses if any lead of the organisation with the same number, however typed and also if deleted, has `doNotCall`. A failed lookup stops the call.
4. From the security review: the opt-out is saved before the call is ended or a signal is stored. A demo call gets its record when it starts, so a spoken opt-out works during the call. Outreach never reuses a demo lead. A missing lead id, or a number that isn't the lead's, is refused.

## Existing data
Older badly formatted rows in `DncEntry` are not rewritten. The lead that asked is still marked `doNotCall`, and step 3 now finds it, but only within its own organisation. Before go-live, check any database that has taken real calls for rows where `phoneE164` doesn't start with `+`.

## Not included
- Nothing in the product records consent (CAL-095).
- Opt-out messages from Vapi and unusual number formats (CAL-096, CAL-097).
- Calling hours and the spending cap (CAL-090).

## Log
- 2026-12-25 built on top of CAL-070 PR 1. calling-service: 129 tests pass; six deliberate breaks each fail a test. The opt-out query was run on a temporary Postgres 17 with nine number formats.
- 2026-12-25 security review: PASS WITH NOTES. Findings 2, 3, 4, 8 and 9 fixed here; the rest filed as CAL-096 and CAL-097.
- 2026-12-25 re-review: PASS WITH NOTES. R1 to R5 fixed here: follow-up calls refuse demo leads; the webhook only records a demo (no job, push, embedding or tools); a demo keeps one complete record; an opt-out on a call that isn't saved yet is obeyed; sandbox calls are read from our database, so they can't open the circuit breaker all organisations share.
