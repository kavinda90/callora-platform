# CAL-280 security review: our own note is not shown as a call's summary (first part)

**Verdict: PASS WITH NOTES.** No route to a customer, a vendor or the AI was found that still carries the note. The two low findings are about the tests, not about a leak. Merge when CI is green.

Branch `cal-280-own-note`, commit `85246b7` (PR 220, draft), reviewed 2026-12-30 against `cal-012-shared-tests`.

Run: calling (1,815 pass), campaign (665), crm (411, 5 skipped), lead (295), root tests (1,843); build of `shared`; type checks of calling, campaign, crm and lead. The guard's own two patterns were tried on changed copies of a source text in memory.
Not run: the real-database checks in `tests/integration/` and the image builds. All CI jobs were still pending at the time of the review.

## What was checked

| Question | Result |
|---|---|
| Lead list, lead page, campaign page, call score page, contact history | All use `customerCall()`. Every read keeps its organisation filter; the change touches no `where`. |
| Data export | Call rows pass through `customerCall()`. Tool events, GoHighLevel sync events and webhook deliveries are exported too, but the code that writes them doesn't put a call's summary there. |
| GoHighLevel | The note is built from the cleaned summary (`services/crm-service/src/services/ghlSync.ts:185`). This is the only place found that sends a saved call summary to a vendor. |
| Webhooks to customers, Zapier | The only caller of `emitTenantEvent` is the Resend webhook, for email events. No call summary is sent. Zapier uses the same webhooks. |
| Public API | It goes through the gateway to the same service routes, so it gets the same cleaned answers. |
| Emails | The call worker uses the transcript and the new AI summary, never the saved one. The coaching email's summary is the digest's own. |
| The AI's judging | Qualification, call scores, coaching and prompt comparison read the transcript. `callOutcome()` gets the summary from the call's result, not the saved one. |
| Transcript search | Only transcript pieces are stored and returned. |
| Demo page | Does not use `customerCall()`, rightly: an outreach call never reuses a demo lead (`services/calling-service/src/routes/internal.ts`, the lead lookup in `/outreach-call`). |
| Frontend | It shows what the services answer and has no database access. The pages handle an empty summary. |
| Operators | platform-service doesn't read calls' summaries. |
| Matching a result to its recipient | Still works. `callResult.ts:216` reads the saved row itself, not a cleaned copy, before the result replaces the summary. Both writers use `OUTREACH_NOTE`, whose text is unchanged, and the ids fit the pattern. |
| Off-limits files, secrets, compliance checks | Not touched. |

## Findings

### 1. Low: the guard looks at a file, not at each read

`tests/call-costs.test.ts:89-92`

A file passes as soon as it uses `customerCall` once anywhere. `services/lead-service/src/routes/leads.ts` has two reads (lines 29 and 91). With the cleaning removed from one of them, the guard stays quiet; with both removed, it reports the file. It also doesn't see a summary read through a relation with named columns (`calls: { select: { summary: true } }`) or through raw SQL. Services outside `routes/`, such as `ghlSync.ts` and `aiOptOuts.ts`, aren't in its list at all.

*Scenario:* someone rewrites the single-lead answer and drops the cleaning. All tests pass, and the lead page shows part of the script again.

*Fix:* compare the number of reads with the number of uses in each file, add the relation form to the pattern, and add the two services to the list.

### 2. Low: three of the changed places have no test of their own

`services/lead-service/src/routes/leads.ts:31` and `:94`, `services/campaign-service/src/routes/analytics.ts:78`, `services/crm-service/src/services/ghlSync.ts:185`

The export, the campaign page, the contact history and the AI opt-out list have a test with a real note in it. The lead routes, the call score page and the GoHighLevel note don't. GoHighLevel matters most: the text leaves Callora and can't be taken back, and the guard doesn't cover that file.

*Scenario:* the GoHighLevel text is changed to use `call.summary` again. No test in this branch that I found would notice.

*Fix:* one test for the GoHighLevel note with an unanswered outreach call, and one for each lead route.

## Do the tests prove what they say?

Mostly. The new campaign and export tests check the answer itself. The campaign test's fake database now follows the `include` it is given, which makes it stricter, not weaker. The matching tests in `lostResult.test.ts` and `callClaim.test.ts` still spell the tag out in full, so a changed `OUTREACH_NOTE` would be noticed. The pattern in `callResult.ts:216` is still its own copy of that text; building it from `OUTREACH_NOTE` would be tidier, but nothing is wrong today.

## Summary for the human

When an outreach call is running or wasn't answered, Callora keeps a private note in the place of the call's summary, with part of the customer's own script. This change hides that note everywhere I could find that a customer or GoHighLevel would have seen it, and results are still matched to the right person. It was never a leak between customers. The remaining notes are about tests: the automatic check can miss a future mistake in a file that does it right elsewhere, and the GoHighLevel text has no test. Neither needs to hold up the merge, but CI must be green first.

## After the review (main session)

- **1:** fixed: the guard counts reads and uses per file, sees the relation form, and covers `aiOptOuts.ts`. Raw SQL on calls isn't covered; `ghlSync.ts` has its own test.
- **2:** fixed: tests for both lead routes, the call score page and the GoHighLevel note.

Not rechecked by the reviewer.
