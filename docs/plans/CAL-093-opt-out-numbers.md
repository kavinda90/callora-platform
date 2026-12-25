# CAL-093 and CAL-089: opt-outs and consent before a call

## Problem
- A spoken "stop calling" saved the lead's number as typed, but the check before a call looks it up in E.164.
- Consent was read from the first lead in the organisation with the same typed number, which could be a different lead.

## Change (calling-service only, no migration)
1. `callSignals.ts` saves the number in E.164. An expired entry blocks again.
2. `vapi.ts` `preflight` takes the id of the lead being called and reads consent from that lead, scoped to the organisation. No such lead: refused.
3. `hasOptedOut` refuses if any lead of the organisation with the same number, however typed and also if deleted, has `doNotCall`. A failed lookup stops the call.

## Existing data
Older badly formatted rows in `DncEntry` are not rewritten. The lead that asked is still marked `doNotCall`, and step 3 now finds it, but only within its own organisation. Before go-live, check any database that has taken real calls for rows where `phoneE164` doesn't start with `+`.

## Not included
- Nothing in the product records consent (CAL-095).
- Calling hours and the spending cap (CAL-090).

## Log
- 2026-12-25 built on top of CAL-070 PR 1. calling-service: 129 tests pass; six deliberate breaks each fail a test. The opt-out query was run on a temporary Postgres 17 with nine number formats.
