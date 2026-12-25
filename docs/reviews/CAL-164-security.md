# CAL-164 — security review

Commit `b3534a4` on `cal-164-followup-run`, without CAL-165 and CAL-081 below it. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-164-followup-run.md`

**Verdict:** FAIL

Two acceptance criteria aren't met. A run longer than 15 seconds shows the customer "Follow-ups failed" while the calls go on, because the page gives up before the 20-second answer (finding 1, criterion 5). And a lead whose area code isn't in our table is called by New York time, so a Los Angeles number can be called at 5:05 in the morning (finding 2, criterion 2). Both fixes are small.

The commit is still clearly better than `main`, which checks no calling hours here and writes made-up results. Consent, opt-out, do-not-call, quota, trial, blocked and "never twice" all held against the real services. Normal campaign runs are unchanged.

No off-limits file, migration or dependency is touched.

## Findings to fix before the merge

**1. Medium: the page never gets the 20-second answer.** `services/campaign-service/src/routes/campaigns.ts:479`, `frontend/src/lib/api.ts:24`
`fetchWithAuth` gives up after 15 seconds without data.
*Run:* the real `rawRequest` against a server that answers after 20 s fails after 15,005 ms with "upstream timeout (15000ms)". The page then shows "Follow-ups failed: ..." while the run goes on calling people. "The rest are being started" can't appear.
Pressing again is safe: nobody is called twice.
Fix: answer after about 10 seconds, and add a test that keeps this below the frontend's limit.

**2. High (legal, TCPA), older rule: an unknown state counts as New York.** `services/campaign-service/src/lib/followUpRun.ts:57`, `lib/callWindow.ts:58-64` and `:287-296`
No code writes `Lead.state`, so the area code always decides. If the code isn't in the table, the hours are 8:00 to 21:00 New York time.
*Run* for 08:05 in New York:
- 424, 628, 669, 279 and 820 (California, 05:05) and 983 (Colorado, 06:05) are all "open". 310, which is in the table, is closed.
- `+44 20 7946 0958` (London) is read as Maine, from its last ten digits. Only the Pro and Enterprise plans can call abroad.

Campaign runs use the same rule, so this isn't worse than a normal campaign. But the commit and CAL-090 say the hours are now checked.
Fix, for both: with no known state, call only when it is allowed in every US time zone we call, and don't guess a state for numbers outside North America. Also add the missing area codes.

## Other findings

**3. Medium, older: a follow-up run calls numbers on the customer's Blacklist page.** `followUpRun.ts:37`
*Run:* the follow-up run called a blacklisted number once; Start skipped the same case. Start (`campaigns.ts:323-341`) and the sweep (`sweep.ts:98-109`) both filter, the follow-up run never did. Our privacy page says the blacklist is checked before calls are placed (`frontend/src/app/privacy/page.tsx:139-140`). CAL-097 covers part of this.
Fix: the same filter here, or better, in calling-service's checks before every call.

**4. Medium: the old slowness was the only limit on how many calls run at once.** `followUpRun.ts:39-80`
- *Run:* 40 calls started in 1.1 s against a fake provider. The run takes no concurrency slot, so the operator's cap and the "noisy neighbour" brake don't apply. Slots count campaign jobs, not calls, so a normal campaign has a similar gap.
- *Run:* if the provider answers 429, the run stops cleanly and the leads stay due. If it answers 400, those leads become `FAILED` and are never called: five in a row here, until the circuit breaker opened. The breaker is shared, so all customers' calls then stop for 30 seconds.
- **To check:** which status Vapi gives above its limit of simultaneous calls. If it is 400, a large follow-up run loses leads. I couldn't look this up.

Fix: take a slot for the run, and treat Vapi's "too many calls" as "try later" (`services/calling-service/src/services/vapiClient.ts:99-102`).

**5. Medium, older: in production no spend cap is checked for this route.** `bundles/edge/src/index.ts:315`
Only the standalone gateway has the check. `edge` has none for `/api/campaigns`, although a comment in `sweep.ts:81` says so (*read*). *Run:* 40 calls, no spend-cap request. Even with the gateway, one press reserves $1 for any number of calls. The monthly call quota is exact and does hold. CAL-090 mentions follow-up calls, but not that `edge` lacks the check.

**6. Low, new for follow-ups: an organisation without a prompt can now make calls.** `campaignWorker.ts:298-299`, `services/calling-service/src/routes/internal.ts:247-248`
calling-service refuses a call without a prompt. The lead's context is now put in front, so the text is no longer empty.
*Run* with no prompt set: the plain lead wasn't called. The one with enrichment data was, with only "Context for this prospect — industry: dentist." as instructions. Campaigns already did this.
Fix: refuse in calling-service when the prompt itself is empty, before adding the context.

**7. Low: "Started 0 calls." in green, without a reason.** `frontend/src/lib/follow-up-message.ts:19-23`
*Run:* that is the whole message when every lead was refused for consent or do-not-call, no number or prompt is set up, or each call failed. A call that may have been made (504) isn't mentioned either.
Fix: count the refused and the failed leads, and say so.

**8. Low: a stop after the answer leaves no trace.** `campaigns.ts:499`
If a run stops later for quota, a blocked account or an unavailable provider, `progress.stopped` is lost: no log line, nothing on the page (*read*). An exception is reported.
Fix: log the campaign ID, the counts and the reason when a late run ends.

**9. Low: a run on an already cancelled campaign can't be stopped.** `followUpRun.ts:51`
*Run:* cancel was pressed during such a run, and all three leads were still called. The page offers Cancel only while a campaign is running or has postponed calls, so few customers will meet this. The same goes for a cancel followed quickly by Start.

**10. Low: tests.** See question 6.

## Answers
**1. Compliance.** *Run* with the real `core` and `io` against a real database, unless marked.

| Can it call someone... | Answer |
|---|---|
| outside calling hours | Not when the state is known. Yes for unknown area codes: finding 2 |
| without consent, or who opted out | No. Lead marked `SKIPPED_NO_CONSENT` |
| on the do-not-call list | No. Marked `SKIPPED_DNC`. The Blacklist page is ignored: finding 3 |
| twice | No: two presses at once, a second press during a run, a kill, a stop |
| over the quota | No. Limit 2: two calls, then "quota" |
| over the trial limit | No. Two campaigns pressed twice each, 30 leads: exactly 20 calls |
| for a blocked organisation | No. Suspended during a run: it stops with "blocked" |
| for a deleted organisation | No (*read*: the same check covers it) |
| for a deleted lead or campaign | No |

The old slowness: findings 4 and 5. Quota and trial limit don't depend on it.

**2. `placeCall`.** Nothing differs for campaign runs (*read*, line by line). The code moved unchanged. The new outcome `called` is counted exactly like `handled`, and `runId` is still sent.

**3. The answer while the run goes on** (*run* unless marked).
- **Several clicks:** each press starts its own run, and the claims share out the leads. In the test two runs made two calls each, one per lead.
- **Cancel:** stops before the next lead. A call already asked for still goes out. Exception: finding 9.
- **Shutdown:** after the answer, `core` exited in 24 ms with code 0. The call in progress was recorded by `io`, and the rest stayed due and was called on the next press.
- **Failure after the answer:** reported once, with the error's name and no text. The process stayed up. `Promise.race` already handles the rejection, so none goes unhandled.
- **Memory:** no leak. But each press loads all due leads with all their fields and keeps them until its run ends, and only the general limit of 120 requests a minute applies (*read*). Selecting only the needed fields and at most 500 leads, as the sweep does, would bound it.

**4. Tenant isolation.** Clean. The organisation comes only from the verified session. The campaign, lead and status queries all filter on it, and so do the lead updates in `placeCall`. *Run:* another organisation's campaign gives 404.

**5. Messages and logs.** Messages: findings 1, 7 and 8. "Started", "must wait for calling hours" and the stop reasons are otherwise true. Logs hold lead IDs, status codes and error names, no phone number or name.

**6. Tests.** I removed or weakened 26 conditions, one at a time; 17 were noticed. These 9 weren't:
- **Hours:** the lead's state ignored; the area code ignored. The tests replace the whole hours module, so finding 2 can't show up.
- **Isolation:** due leads not limited to the campaign; not limited to the organisation (the other organisation's lead in the test has no phone, so it is skipped anyway); the cancel check not limited to the organisation.
- **Failures:** a late failure not reported; a lost answer ending the run; the error's text in the log; the check for a missing phone.

The most important gap is the campaign filter: without it, one press would call the due leads of all the customer's campaigns.
Also, `campaign-worker-fire-and-forget.test.ts` expects to finish within 100 ms and sometimes failed when the machine was busy.

## What I ran
Everything in temporary copies, since deleted, with fake keys and no outside requests. I used my own Postgres and Redis on other ports and stopped both.
- campaign-service tests (225) and root tests (1,198): all pass. Type checks of campaign-service and the frontend: clean.
- The three follow-up cases of `repeat-calls.check.mjs`: pass. 15 cases of my own on the same setup.
- The frontend's request function and message function, on their own.

My Postgres has no `vector` extension, so I built the tables from the schema, with those columns as text, instead of running the migrations.

**Not run:** the other cases of `repeat-calls.check.mjs`, the tests of the other services, the page in a browser, a real Vapi call.

## Summary
Don't merge yet. Answer the page before its own 15-second limit, and treat an unknown state cautiously instead of as New York; both are small. While there, I'd also apply the Blacklist page, since the privacy policy promises it. Before go-live, take a concurrency slot for these runs, find out what Vapi answers above its call limit, and check the spend cap in production. The core of the change is sound: nobody was called twice, without consent, over a limit or for a blocked account, and campaign runs behave as before.

## After the review (main session, 2026-12-25)
- **1: fixed.** The answer comes after 10 seconds.
- **2: fixed for all campaigns.** Without a known state, calls go out only between 8:00 Pacific and 20:00 Eastern. States in two time zones (Texas, Florida and eleven more) must be inside calling hours in both. No state is guessed for numbers outside North America; they use the unknown-state hours, which are wrong for them: CAL-173.
- **3: fixed**, for the run and for the count on the page.
- **4 and 5:** on CAL-090. **6, 7, 8: fixed.**
- **9: accepted.** Such a run stops at most when its leads are done.
- **10: tests added**; the 100 ms limit in the older test is now 2 s.

## Re-review
Commit `e4f6e93` only, without the CAL-165 merge below it. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Both blocking findings are fixed. In the 50 states and DC, two small places can still be called up to an hour outside the hours (note 1). Guam, the Northern Marianas and American Samoa can be called at night (note 2), and always could. Both are quick to fix, and I'd do them before go-live.

**1. Calling hours.** *Run:* every state and the unknown case, every 5 minutes on 8 days, including both clock changes, against each time zone the state has.
- **Right:** every other state, and the unknown case for the four mainland time zones and Puerto Rico. `nextAllowedWindow` gave the first allowed minute each time. The new area codes are right, and London is no longer read as Maine.
- **Note 1, low: the list lacks two states** (`callWindow.ts:44-50`). Nevada: West Wendover is on Mountain time, so it can be called until 22:00. Alaska: the western Aleutians (Adak) are an hour behind, so from 7:00. Add `NV: "America/Denver"` and `AK: "America/Adak"`.
- **Note 2, medium, older: US numbers outside the states** (`callWindow.ts:66-74`). Area codes 671 (Guam), 670 (Northern Marianas) and 684 (American Samoa) count as unknown: Guam can be called from 2:00, Samoa from 5:00. Every plan can call them, because calling-service treats all `+1` numbers as domestic (`numberPolicy.ts:67-74`). CAL-173 covers Canada and other countries, not these. Give them their own hours or refuse them.
- Newer area codes missing from the table, such as 350, 369 and 837 (California), are safe: they get the unknown-state hours.

**2. Blacklist and deleted leads.** Fixed for the run and for the count on the campaign page, limited to the right organisation.
- **Note 3, low:** the Follow-Ups page counts for itself (`frontend/src/app/(dashboard)/follow-ups/page.tsx`), so it can still offer "Run 1 Follow-Up" for a blacklisted lead. The answer is then "Started 0 calls." in green, without a reason.
- The list is read once per run and compared as exact text (CAL-097).

**3. Empty prompt.** Correct (*read*, and covered by a test).
- **With a prompt variant:** the variant is used with the lead's context in front, also when the organisation has no prompt of its own.
- **Without any prompt:** refused before anything is claimed or charged. A campaign then tries again and ends `STOPPED`, as it already did for leads without context.

**4. The late-run log line.** No personal data: the campaign ID, three counts and a fixed reason.

**Note 4, low: "Open the campaign to see why."** (`follow-up-message.ts:25`) The campaign page shows no reason when the prompt or phone number is missing (CAL-167). After a second press during a run, leads the first run is calling are also reported as "not called".

**Tests.** 13 changes, 9 noticed. Not noticed: Arizona or Oregon removed from the two-zone list, due leads not limited to the organisation, and the late log line removed. The campaign filter, the most important gap last time, is now tested.

**Ran:** campaign-service (258) and calling-service (558) tests and their type checks, all clean, in a temporary copy, since deleted. **Not run again:** root tests, the restart check, the frontend type check.

### After the re-review (main session, 2026-12-25, on `cal-171-retry-settings`)
- **1 and 2: fixed**: Nevada, Alaska and the five territories, with tests. **3 and 4:** the messages say what is true now.
