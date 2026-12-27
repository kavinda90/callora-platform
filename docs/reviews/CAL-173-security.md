# CAL-173 security review: calls to the US, Canada and Singapore only, in calling hours there

Branch `cal-173-call-countries`, commit c83d3f1 against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
Plan: `docs/plans/CAL-173-call-countries.md`. Decision: `docs/decisions.md` D-022.

**Verdict:** FAIL (BLOCK), for finding 1 only. The country rule holds on every call path. But a stored province now replaces the strict hours for a US number
whose state we don't know, which `main` doesn't do. The fix is a line or two and a test.

*Run* means the branch's real code, without a database or vendor (Node 22, time zone data 2026e). *Read* means by reading only.

## Findings

### 1. High: a stored Canadian province widens the hours of a US number with an unknown area code
`shared/src/callWindow.ts`, `callStates`. *Run.* If the area code isn't in our list, the hours are the strict ones (11:00-20:00 in New York). A stored state
replaces them, and this branch lets a province do so too. Several area codes in use in California, Texas and Florida aren't in the list. With "ON" stored, a
Californian number was allowed at 6:30 local time, with "NL" at 5:30; with "AB", a Florida number at 21:45. `main` ignores the province and refuses all three.
The final check before the dial uses the same function, so nothing else stops the call.
*Fix:* when the number gives no state and the stored one is a province, return both `null` (the strict hours) and the province. Test the three cases.
*Already on `main`:* a stored US state replaces the strict hours too, and a test expects it. With "NY" stored, the Californian number was allowed at 5:00.
Adding the missing area codes, or always keeping `null`, closes that as well. File it if it isn't done here.

### 2. Medium: a Singapore number typed without "+" can be called as a US number
`shared/src/phone.ts`, `parsePhone` (not changed here, but it matters now that Singapore is offered). *Run:* 65 and eight digits are ten digits, the length of a
US number. Many mobile numbers are then read as area code 659 (Alabama), and landlines as 656 (Florida). They count as callable, so a stranger would be
called on the consent given for somebody else.
*Fix:* without "+" or a leading 1, treat ten digits that start with 653, 656 or 659 as not callable; the existing message asks for the country code.

### 3. Low: a refused country is recorded as a do-not-call entry
`services/campaign-service/src/workers/campaignWorker.ts:316-320`. *Read:* the lead becomes `SKIPPED_DNC`, with `BLOCKED_DNC` and `CALL_BLOCKED_DNC` in the logs,
as if the person had opted out. The audit entry's details do hold `country_not_called`. Only the demo page explains it.
*Fix:* treat `country_not_called` as `unreadable_phone_number` is treated there, or give it a status of its own.

### 4. Low: the next start can be wrong for Guam or the Northern Marianas with a Canadian province
`shared/src/callWindow.ts`, `nextAllowedWindow`. *Run:* no two regions never meet, but these pairs have up to 71.5 hours between common hours over a weekend,
and the search stops at 48. The answer is then "8 hours from now". The lead is only postponed again, a few times, with an audit entry each; it is never dialled
wrongly. The comment "only for two states whose hours never meet" is no longer true, and the time shown to the customer is wrong.
*Fix:* search 4 days (`4 * 96`) and correct the comment.

### 5. Low: Ontario's second zone counts only for area code 807
`shared/src/callCountries.ts`, `ON`. *Run:* a person in the north-west of Ontario with another Ontario number can be called from 8:30 their time, also with "ON"
stored. The plan says "all of them, if it has several". A number that moved can't be known, but for the US a state's second zone always counts.
*Fix:* say so in the plan, or give `ON` the zones of `ON_NORTHWEST`, at the cost of an hour or more each day.

## Answers

1. **Another country?** No. All real calls go through one function (*read*): campaign, follow-up, outreach and demo. Its country check reads the same normalised
   number that is dialled, before the sandbox branch. There is no call transfer. The 21 other countries' codes under +1 are refused (*run*).
2. **Unusual writing** (*run*): brackets, spaces, a leading 1, "00" and extensions gave the same region before and after normalising. See finding 2 for the exception.
3. **Area codes** (*run*): none doubled, none in both lists. By my knowledge, no Canadian code in use is missing; I had no official list to compare. An unlisted code counts
   as US with the strict hours. Toll-free and similar codes do too, as before.
4. **Time zones** (*run*): for a year, every quarter of an hour that is allowed was inside the hours at BC's, Alberta's, Saskatchewan's, Manitoba's, Yukon's and
   the territories' year-round offsets. Those offsets are listed as fixed zones, so older data can only narrow the hours. That was not run with older data.
   The production bundles use Node 22, not 20; the code handles Node 20's "24" for midnight (*read*).
5. **Weekday and weekend** (*run*): taken in each zone separately. The next start is right from Friday to Saturday, Saturday to Sunday and Sunday to Monday.
6. **Refused leads** (*read*): the refusal comes before the claim, the spend cap and the usage unit. Campaign leads end, outreach recipients stop, neither is
   asked again. Outside the strict hours a lead abroad is postponed once first. A follow-up run doesn't retry it.
7. **Plan tier** (*read*): the rule was used only here. Its removal opens no other country; it opens Singapore on every plan, as D-022 says.
8. **Tests** (*run*): calling-service 1,103 and campaign-service 495 pass; shared and calling-service typecheck. They cover the hours and countries well, but
   not findings 1, 2 and 4, nor what a campaign does with `country_not_called`.

Tenant isolation, secrets, webhooks and off-limits files: nothing touched. The log line has only the last four digits.

## For the lawyer (not judged here)

- Canada: hours, Sundays and holidays (the code knows no holidays); whether an AI voice needs express consent; National DNCL registration and checks, and by whom.
- Singapore: the hours, which are our own choice; the DNC Registry check, which Callora doesn't do; naming the caller, how to reach them, showing the number.
- Both: whether the `consentGiven` tick is enough proof of consent.

## Summary

Callora can no longer dial any country but the US, Canada and Singapore, and refused numbers cost nothing. The hours match the plan for Canadian and Singapore
numbers. One gap must be closed before merging: a lead with a Canadian province and a US number we can't place could be called early in the morning or late in
the evening. I advise fixing the Singapore numbers typed without "+" before customers import Singapore lists. The lawyer's questions stay open and should be
answered before the first call to Canada or Singapore.

## After the review (main session)
1. Fixed for stored provinces and for stored US states, with tests. 2., 3. and 4. Fixed, with tests. 2.: an opt-out typed that way
blocks both numbers. 5. Said in the plan.

## Re-review

Commit 017ad25 against `origin/main`, 2026-12-27. **Verdict:** PASS WITH NOTES. All five findings are closed in the code, and nothing new can be dialled.

*Run*, each fix taken out in turn in a temporary copy:

| Finding | Closed | Test fails without the fix |
|---|---|---|
| 1 strict hours | Yes. With each of the 71 states and provinces stored, over two weeks, a number we can't place was never allowed outside the strict hours | Yes, 4 |
| 2 Singapore without "+" | Yes, not callable; an opt-out blocks both readings | Yes, 2 and 1 |
| 3 status | Yes, `INVALID_PHONE` | Yes, 1 |
| 4 four days | Yes, 69 hours found | **No**, see note 2 |
| 5 Ontario | Yes, in the plan | - |

The tests of calling, campaign, lead, crm, platform and notification pass. All places that save an opt-out handle more than one number (*read*).

### Notes

1. **Medium (function, not safety): real US numbers in area codes 656 and 659 can't be called after an import.** `services/campaign-service/src/routes/campaigns.ts:43`.
   *Run:* "+1 656 234 5678" is accepted, but `importedPhone` stores the ten digits, which now read as not callable. So the lead ends as `INVALID_PHONE` at
   the dial, although the customer wrote the number as our message asks. Leads found through Google keep their "+1" and aren't affected.
   *Fix:* store `parsed.e164` when the ten digits alone aren't callable, with a test that what is imported can be read again as callable.
2. **Low: the test for finding 4 proves nothing.** `services/campaign-service/src/__tests__/callWindow.test.ts:114`. *Run:* calls are allowed at its start time,
   so it passes with 48 hours too. *Fix:* start at `2027-01-16T01:00:00Z` and expect `2027-01-18T22:00:00.000Z`.
3. **Low: two ways of writing still block only the US reading.** `shared/src/phone.ts:128-129`. *Run:* a Singapore number without "+" that has an extension or
   full-width digits. The customer is shown the number we read. Not worse than before. *Fix:* test the text after normalising it and removing the extension.
4. **Low: a refused country is shown as "Phone number can't be read".** `frontend/src/lib/leadStatus.ts:2`. *Read.* Better than an opt-out, but not the reason.
   *Fix:* "Phone number can't be called".

I advise fixing notes 1 and 2 before merging; 3 and 4 can go to the backlog. The lawyer's questions are still open.

### After the re-review (main session)
Notes 1 to 4 are fixed, 1 to 3 with tests.
