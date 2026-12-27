# CAL-090 — security review

Commit `b71d49e` on `cal-090-calling-hours`, against `0b0c5f3`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** FAIL

Only finding 1 must be fixed before merging. It is one line in a test. The calling-hours check itself is in the right place, and I found no way around it today. No migration, dependency or off-limits file changed.

*Run* means I ran it in a copy, *read* means I only read the code.

## Before merging

**1. Medium, new: campaign-service's tests now fail, so CI will be red.** `services/campaign-service/src/__tests__/enqueueCallRemoved.test.ts:30`. *Run.*
All 414 tests pass, but vitest ends with "1 error" and exit code 1: 9 of 9 full runs of this commit, 0 of 7 of its parent. The test replaces `@callora/shared` with a list that has no `buildStateDefaults`, which `callWindow.ts` now takes from there. The seeding at start (`src/app.ts:29`) fails, and so does its error handler, because `reportError` isn't in the list either.
*Scenario:* `npm run test:all` fails in CI's "Unit tests" step.
*Fix:* add `buildStateDefaults: () => []` to that mock. With it the exit code is 0 (*run*).

## Before the first real call

**2. Medium, cost, made worse by this change: each retry at Vapi's limit uses up 50 cents of the customer's spend cap, with no call.** `services/calling-service/src/services/vapi.ts:353`, `services/calling-service/src/services/vapiClient.ts:103`. *Run* for the amounts, *read* for the rest.
`reserveSpend` comes before the request to Vapi and can't be given back. Until now a 400 ended the lead, so it cost 50 cents once. Now the lead is tried again.
*Run:* five refusals for one lead reserved 250 cents, with 0 calls and 0 units used.
*Scenario:* the lines are full. A campaign tries every 30 seconds and can lose up to $10 before it stops. Each outreach recipient tries every 5 minutes with no end. The default cap is $100 a day, so 200 refusals use it up, and then the customer's real calls are refused or the campaign is paused. Calling hours make this likelier, because everyone who waited overnight is now due at the same minute.
*Fix:* reserve again only for a call that wasn't tried before, or give the amount back on `unavailable`. A limit on our own simultaneous calls below Vapi's would avoid most refusals.

**3. Medium, new use of an older pattern: Vapi's limit opens the circuit breaker for every customer.** `services/calling-service/src/services/vapiClient.ts:103`, `services/calling-service/src/lib/circuitBreaker.ts:77`. *Run.*
Five refusals in a row, from any customers, stop all requests to Vapi for 30 seconds. That includes reading a call's state and buying a number. The sixth try was refused without a request. A 400 counted before too, but its lead wasn't tried again.
*Scenario:* one customer fills the lines. Other customers' campaigns get 20 rounds without a call and are `STOPPED` after about 10 minutes, and nothing starts them again.
*Fix:* don't count this refusal, or 429, as a failure of Vapi. Don't count it as an empty round either, or wait longer between rounds.

**4. Low today, high once anything writes `Lead.state`: the state is believed even when it contradicts the number.** `services/calling-service/src/compliance/callingHours.ts:24`, and the same rule in `campaignWorker.ts:193` and `followUpRun.ts:69`. *Run* for the hours, *read* for who writes it.
No service writes `Lead.state` today: not the import, the lead search, outreach, the demo or any route. So a customer can't use this now.

| Number | `state` | Allowed from, where the phone is |
|---|---|---|
| Hawaii (808) | none, `HI`, `hi` | 8:00 |
| Hawaii (808) | `""`, `" HI"`, `Hawaii` | 6:00 |
| Hawaii (808) | `NY` | 3:00 |
| California (415) | `NY` | 5:00 |
| California (415) | `""`, `California` | 8:00 (until 17:00) |

The times are for January. `??` keeps an empty string, and an unknown text gives the hours of an unknown state, which are only safe on the mainland.
*Fix:* a call must be allowed by the area code's state **and** by the lead's state, if that is a known code. Put the rule in one shared function, so that all three places agree. This also makes the test "the lead's state comes before the area code" wrong; a person who moved is then called in the hours that suit both places.

## Later

**5. Low: no test notices if the check moves behind the spend reservation.** `services/calling-service/src/__tests__/callClaim.test.ts:38`. *Run:* with the check after `assertCanDial`, all 873 tests pass, because `reserveSpend` does nothing in the mock. Each refusal would then use up 50 cents. *Fix:* expect no reservation in the "outside calling hours" test.

**6. Low: a call can start a little after closing time.** `services/calling-service/src/services/vapi.ts:241`. *Read.* After the check come the key, the spend cap (up to 5 seconds), the claim and the request (up to 30 seconds). A lead checked at 20:59:50 can ring just after 21:00. *Fix:* close a minute or two early in `assertCallingHours`.

**7. Low: outreach that waited overnight is due all at once.** `services/notification-service/src/workers/outreachOrchestratorWorker.ts:357`. *Read.* Waiting recipients hold nobody up during the night, since they aren't read until `nextAt`. At 8:00 they all are, and one worker takes 250 at a time, one after the other, for all customers. A customer with thousands of recipients delays the calls and emails of others who are due later that morning. *Fix:* share each round between organisations, or spread `nextAt` over some minutes.

**8. Low, documents:** the new row under Done in `docs/backlog.md` has fewer columns than the others.

## The questions asked

1. **A way past the check:** none found. `createCall` is the only request that dials; its two callers, `initiateCall` and `placeCall`, both go through `prepareDial`. Nothing is claimed, charged or reserved before a refusal. A refused demo or outreach call still leaves the lead it created, as other refusals do.
2. **The customer's influence:** see finding 4. Every way of writing a US number that may be dialled gave the same state in the campaign worker and in calling-service (14 forms, *run*).
3. **Opt-outs:** they win on all four routes in calling-service, because `preflight` comes first. Only `/internal/call` has a test for it. A campaign checks the hours before it asks, as it did before, so there a lead who opted out can first show as postponed. It isn't called.
4. **Outreach:** no loop, and no skipped or repeated step. A missing, unreadable or past `nextAt` means another try in 5 minutes. `nextAt` was always inside the hours and never more than 24 hours away (every state, a whole year, *run*).
5. **Campaigns and follow-ups:** both check the hours by the same rule first, so the new 409 only comes in the seconds around closing time. A campaign leaves the lead, and 30 seconds later postpones it, which counts as handled. It can't add up to 20 empty rounds. A follow-up run counts it as not called, and it stays due.
6. **A call that may have been made:** only a 400 that names concurrency changed, and with a 400 Vapi has refused the request. A 5xx or a lost answer is still unknown and never repeated. Vapi's real answer still has to be seen in the first test call, as the plan says.
7. **Tests:** 14 of 15 changes to the code were noticed: the check removed, inverted, before the opt-out, before the sandbox, after the claim, missing for the demo or without the state, and each new answer. The exception is finding 5. The setup file that opens the hours hides nothing else I found, because `callClaim`, `callingHours` and `orgClosedDial` use the real rule at a fixed time.

## What I ran

In a copy, now removed: the tests of calling-service (873 pass), notification-service (2,000 pass) and campaign-service (414 pass, exit code 1), `tests/phone-formatters.test.ts`, the 15 changes, and scripts for findings 2 to 4. `callWindow.ts` moved without a changed line (`diff`). calling-service typechecks.
Not run: the whole test suite, the frontend, the checks that need Postgres or Redis (among them the changed `tests/fixtures/repeat-calls/preload.cjs`), and anything against Vapi.

## Summary for the human

Every kind of call now passes one calling-hours check before anything is claimed or charged, and opt-outs still come first. Fix the one test mock and this can be merged. Before the first real call, make sure that Vapi's limit on simultaneous calls doesn't use up customers' spend caps or stop other customers' campaigns, and let the area code count even when a lead has a state.

## After the review (main session)

- **1** fixed: the missing mock is added, and test runs now look at the exit code.
- **2, 3** fixed as far as possible now: after a refusal for too many calls at once nobody asks Vapi for 30 seconds, then
  longer, up to five minutes, and nothing is reserved meanwhile. It doesn't open the breaker and never stops a campaign.
  Giving a reservation back is CAL-188.
- **4** fixed: the area code's hours and those of the lead's state must both allow the call; an unknown state is ignored.
- **5** fixed: tests check that nothing is reserved. **8** fixed.
- **6** accepted in the plan. **7** goes with CAL-192 (other customers get a turn).

## Re-review

Commit `fde71b8`, against `b71d49e`. Reviewer: security-reviewer · 2026-12-26

**Verdict:** PASS WITH NOTES

Nothing is left to fix before merging. Findings 1, 4, 5 and 8 are fixed. Findings 2 and 3 are fixed as far as they can be without CAL-188: at Vapi's limit one refusal still reserves 50 cents, but at most one every 30 seconds, then up to five minutes apart, unless requests run at the same time.

### The points asked

1. **States and hours: correct.** *Run.*
   - A Hawaiian number never gets earlier hours than Hawaii's, whatever is stored: `NY`, `Hawaii`, `""`, `constructor`, `__proto__`, `DEFAULT`, lower case and spaces. A Californian number with `NY` needs both states.
   - Every pair of states has hours in common. The tightest are Guam or the Northern Marianas with Florida or Massachusetts, with two hours or less a day. For those and seven more pairs, checked every five hours for a year, `nextAt` was always open, never in the past and never more than 24 hours away.
2. **The busy time: safe.** *Run.*
   - It always ends, after five minutes at most, and is kept in memory only.
   - Only a 429, or a 400 that names concurrency, starts it. A 500 stays unknown, even if it names concurrency, so no call that may have been made is treated as not sent.
   - While it lasts nothing is reserved, claimed or charged on any route, because all go through `assertVapiReady` first (*read*; tested for `/internal/call`).
3. **The breaker: correct.** *Run.* A refusal in HALF_OPEN closes the breaker, which is right, because Vapi did answer. The busy time then holds the calls back.
4. **The campaign's "busy": correct.** *Read, and partly run.* It can wait without end, as intended, in steps of 30 seconds and without holding the worker. Each round checks again for a cancel, a newer run, a shutdown, the quota and the calling hours. A blocked organisation is paused before the round and by the sweep.
5. **Exit codes: 0** for calling-service (879 tests), campaign-service (416) and notification-service (2,000). *Run.*

### Notes, all low, for later

- **A. Refusals at the same time count as several.** `services/calling-service/src/services/vapiClient.ts:98`. *Run:* two together block everyone for 60 seconds, five together for 300, instead of 30. *Fix:* don't raise the count while `busy.until` is still ahead.
- **B. A call already on its way can end the busy time early.** `vapiClient.ts:278`. *Run:* four refusals, then the answer to an older request: from 240 seconds to 0. It costs one more reservation. *Fix:* ignore a success whose request began before the last refusal.
- **C. The empty rounds aren't reset by a round that ended busy.** `services/campaign-service/src/workers/campaignWorker.ts:422`. *Run:* with 19 empty rounds, a round that made a call and then met "busy" left the count at 19, and the next `vendor_unavailable` stopped the campaign. *Fix:* set `emptyRounds` to 0 there if `handled > 0`.
- **D. The test doesn't prove that the breaker stays closed.** `services/calling-service/src/__tests__/callClaim.test.ts:498`. *Run:* when I let refusals count as failures of the breaker, all 879 tests passed, because the waits are longer than the breaker's 30 seconds. *Fix:* check the breaker's state in that test.
- **E. An area code missing from our list, with a stored state, gets that state's hours alone.** `shared/src/callWindow.ts:132`. *Run* with 416 and `NY`. A newer Californian area code with `NY` could be called at 5:00. Nothing writes `Lead.state` today; decide this before anything does.

### What I ran

In a new copy, now removed: the tests above, `tests/phone-formatters.test.ts`, scripts for points 1 to 4, and five changes to the code. Four were noticed; the fifth is note D. calling-, campaign- and notification-service typecheck. Not run: the whole test suite, the frontend, anything with Postgres, Redis or Vapi.

### Summary for the human

This can be merged. A call now needs the hours of both the area code and the lead's state, and when Vapi is full everyone waits a short while instead of using up spend caps or stopping campaigns. What Vapi really answers at its limit must still be seen in the first test with real calls.

### After the re-review (main session)

**A to D** fixed with tests. **E** is noted in CAL-173.
