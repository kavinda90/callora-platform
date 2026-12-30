# CAL-287 part 2 security review: the notice about used-up AI

**Verdict: PASS WITH NOTES.** No other customer's data and none of Callora's costs are shown. But the notice for trials practically never appears, and one text tells customers something wrong. Fix findings 1 and 2 before merging; both are small.

Branch `cal-287-usage-notice`, commit e39a637, reviewed 2026-12-29 against f6391c0.
Run: all tests of billing-service (937), crm-service (380, and 5 skipped), campaign-service (646) and the root tests (1,782), all pass; type checks of the three services, clean. One short trial on the test database stand-in for finding 1.
Not run: the frontend's type check (its packages aren't installed here), and the isolation check that needs a real database, to which the new route was added.

## What was checked

| Question | Result |
|---|---|
| Tenant isolation | The customer comes from the login only. All three reads use it, and nothing from the request is used |
| Who may ask | Every signed-in person of the customer, as for the spending limit. Overdue, suspended and cancelled customers are refused |
| Callora's costs | Not shown. AI is only a percentage, without tokens, and the spending limit only decides which notice appears |
| Plan limits as enforced | Calls, leads, emails and AI use the same columns and the same "used up" rule. The month is found the same way |
| Load | A few reads by customer id, once per page load. The layout stays when someone moves between pages, so it isn't asked on every click. The other side: the notice can appear or go away only after a reload |
| billing-service refuses or fails | No notice and no card, and the page works. See 5 when it is slow |
| `missedCalls.ts` | Right: 200 calls are read, 20 judged, and skipped ones no longer count. Only a customer with 200 such calls would still be blocked. Up to 600 small reads per customer and round; asking for a newer conversation first would save most of them |

## Findings

### 1. Medium: the notice for a trial doesn't appear when its AI is used up
`services/billing-service/src/services/usage.ts:33`

A trial's money ends at $1.50 (`services/billing-service/src/spendCap.ts:119`). The notice compares with the stored monthly limit instead, which is $1,000 as standard. I tried a trial that had used its whole $1.50: no notice. The daily limit of $100 can't be reached that way either.
The test "a trial's money" passes because it sets the money used to the stored limit, which a real trial never reaches.
The billing page is wrong for the same reason: the Free plan has no AI limit of its own, so a trial sees "AI usage: No limit". The line "These limits start again on the 1st" isn't true for a trial either.
*Scenario:* someone on a trial gets no verdicts any more and doesn't know why. The billing page says that there is no limit.
*Fix:* work out the limit that applies in one place, best in `peekSpendCap`, and use it for both. Test with $1.50 used and the standard limit. For a trial, show the share of its money or leave the AI line out, and change the line about the 1st.

### 2. Medium: after the spending limit, campaigns don't go on by themselves
`frontend/src/components/ai-usage-banner.tsx:7`

"Calls and AI are paused until it resets" sounds as if they then start again. A paused campaign waits for someone to press Start, as the campaign's own page says (`services/campaign-service/src/lib/stopReason.ts:12`).
*Scenario:* a customer waits for the next day, the notice goes away, and nothing is called.
*Fix:* "Your spending limit is reached. Calls and AI are paused. When it starts again, press Start in your campaigns."

### 3. Low: the notice about the spending limit comes late
`services/billing-service/src/services/usage.ts:33`

A call reserves 50 cents and a campaign start $1, but the notice waits until nothing at all is left. With 1 to 49 cents left, calls are refused and no notice appears. The campaign itself does show the reason.
*Fix:* show it when less than one call's reservation is left, with a text about calls.

### 4. Low: "Calls go on" and "Most are caught up on" aren't always true
`frontend/src/components/ai-usage-banner.tsx:6`

- "Calls go on" is wrong if the calls, the call minutes or the spending limit are used up too. The AI limit is checked first and hides the spending limit.
- "Most are caught up on" is a promise that the code can't keep for everyone. Late judging stops at 80 percent of the new month's limit, leaves out calls older than 35 days and those with a newer conversation, and stops for an overdue customer.
- Catching up also starts at once when the customer moves to a bigger plan, which would be useful to say.
*Fix:* "Your plan's AI usage for this month is used up. New calls get no result for now. We catch up on recent ones when the new month starts or you choose a bigger plan, as far as the usage allows." Check the spending limit first.

### 5. Low: a slow billing-service holds up the page
`frontend/src/app/(dashboard)/layout.tsx:103`, `frontend/src/lib/tenantApi.ts:19`

The notice is part of the layout, without a waiting place of its own, and may take up to 15 seconds. The whole page can wait that long for something that is only a hint.
*Fix:* put it in `Suspense` with nothing as the placeholder, or give it 2 to 3 seconds.

### 6. Low: the card leaves out the call minutes
`services/billing-service/src/services/usage.ts:36`

Starter and Pro have a monthly limit of call minutes (`services/calling-service/src/services/planMinutes.ts:4`). It can stop calls while the card shows, say, "300 of 500 calls".
*Fix:* add the minutes, or say below the card that they have a limit too.

## Do the tests prove what they say?

Mostly. Another customer's usage in the same month isn't counted, last month's isn't either, and the edges "one token left", "reached" and "over it" are right. The refusal for closed customers uses the real route. The test for older missed calls would have failed before the change.
Not proven: the trial's money (finding 1). Not tested: a little money left (3), both limits at once (4), and the frontend.

## Recheck of CAL-302 (f6391c0)

**PASS WITH NOTES.** It can be merged.

| Finding | Now |
|---|---|
| 1. Deleted leads | Solved, and the test now imitates the filter of the real client |
| 2. Brackets and dashes | Solved: both sides are read as numbers before they are compared, with tests in both directions. Still open (Low): shared entries with an extension at the end, and numbers that can't be read |
| 3. Other tasks and pages | Partly solved: a task with only a contact is checked by the contact's number. Still open: the contact's own page shows its tasks without the warning (`services/crm-service/src/routes/contacts.ts:43`), and a marked lead of the contact with another number isn't noticed. Do this before go-live |
| 4. Uploaded list | Solved: the page says that it isn't checked |
| 5. Many tasks | Solved: 500 numbers per query. Now all of a customer's marked leads and blacklist entries are read on every visit, which is fine for thousands and slow for very many |

Another customer's contact behind an old wrong link is ignored, with a test, and the contact isn't in the answer.

## Summary for the human

Customers now see how much of their plan they have used, and a notice when the AI has no usage left. Nothing about other customers or your costs is shown. Two things to correct before merging. People on a free trial don't get the notice and even read "No limit", although their AI ends at $1.50. And after the spending limit, customers must press Start again, which the notice doesn't say. The warning on the Tasks page is ready to merge; the contact's page still needs it before go-live.

## After the review (main session)

- **1:** fixed: `peekSpendCap` gives the limit that applies, also for a trial. Tested with $1.49 and $1.50.
- **2, 4:** fixed: texts changed, and the spending limit comes first.
- **3:** fixed: the notice appears when less than one call's reservation is left.
- **5:** fixed: the page doesn't wait for the notice.
- **6:** fixed: call minutes are on the card, counted by the same code that refuses calls.

Not rechecked by the reviewer.
