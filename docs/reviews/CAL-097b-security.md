# CAL-097 part 2 — security review

Branch `cal-097b-refusals`, `3b91700..fef18ce`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-097-phone-optouts.md`, tasks 3, 4, 5 and 8

**Verdict:** PASS WITH NOTES

Fix finding 1 before merging: the Blacklist page can confirm a number as blocked although it is still called. It takes a few lines, and I tried the fix.

No number can be called that couldn't be called before, tenant isolation is intact, and unreadable leads don't hold up a campaign. No off-limits file, migration or dependency is touched.

"Run" means I ran it: the built services on a real Postgres 17, or the real frontend components with React and the Server Actions replaced by stand-ins. "Read" means I only read the code.

## Findings

**1. Medium (legal, TCPA), new message on an older gap: some opt-outs are confirmed but don't block.** `services/lead-service/src/routes/blacklist.ts:79-84`, `shared/src/phone.ts` (`optOutDigits`), `shared/src/blacklist.ts:17`
The entry is stored as typed, and Postgres then looks for the number's digits in that text. For some texts it doesn't find them. The comment in the route says it always does.

*Run:* saved through the route, then checked with the real `findOptOut`:

| Typed on the Blacklist page | Answer | Check for that number |
|---|---|---|
| `+49 (0)30 1234` | 201, "read as +49301234" | **not blocked** |
| `+43 (0)1 12345` | 201, "read as +43112345" | **not blocked** |
| `415-555²-0101` (a footnote mark inside the number) | 201, "read as +14155550101" | **not blocked** |
| `4155550101` in the "outlined" digits of Unicode 16 | 201, "read as +14155550101" | **not blocked** |
| `+49 (0)89 12345`, `004930 1234` | 201 | blocked |

- The first two are normal ways of writing short German and Austrian numbers. If the part after the country code has fewer than 7 digits, all digits are compared, and the typed `0` is in between. `+49 30 1234` is callable.
- The last two are unlikely. JavaScript and Postgres read those characters differently.
- US and Canadian numbers in ordinary characters are not affected.
- The comparison comes from part 1, but the confirmation "It was read as ..." is new.
- A lead marked do-not-call with the phone `+49 (0)30 1234` has the same gap (*run*). A spoken opt-out also saves the number on two other lists, so it should still block (*read*).

Fix: after saving, look up every number in `read.phones` with `findBlacklisted`, and add a row with its `e164` for each one that isn't found. *Run:* with this, 1,074 accepted random texts lost nothing. For marked leads, also compare country code + `0` + national part when that part is short. Add the table to `opt-outs.check.mjs`.

**2. Low, new: "Number already blacklisted" can refer to another number's entry.** `blacklist.ts:35-40` and `:64-66`
Digits are looked for anywhere in an entry, so an entry for one number can cover another.
*Run:* with `415-555-1234` on the list, `+354 555 1234` (Iceland) is answered "already blacklisted" and not saved. The same happens with `+1 288 230 0001` and `+65 8823 0000`; after the first was removed, the second was no longer blocked.
Until then the number is blocked. It needs a foreign number, so it matters mainly for calls abroad (CAL-173).
Fix: call it a duplicate only if the entry found reads as the same number; otherwise save it.

**3. Low, new: the message for a full list invites people to delete opt-outs.** `blacklist.ts:68-77`
The 10,000 limit works. It counts only the caller's entries, says clearly that the number was not added and can still be called, and longer lists keep blocking. But a customer with 10,000 real opt-outs can't add the next one, and "Remove entries you no longer need" suggests deleting one that is legally needed. Support can't raise the limit either, because it is a constant.
*Run:* one check with 10,000 ordinary entries took 9.5 ms, and 30 ms with entries made to be slow, so there is room for a higher limit.
Fix: drop that sentence, keep "contact support", and decide how support helps. The limit itself is noted in the plan as a decision for the user.

**4. Low, new: an opted-out lead can be shown as an unreadable number.** `services/calling-service/src/services/vapi.ts:179-182`, `frontend/src/app/(dashboard)/campaigns/[id]/page.tsx:144-150`
*Run:* `415-555-0101` is on the Blacklist and the lead is `+1 415 555 0101 ext 5`. The refusal says `unreadable_phone_number`, so the lead becomes `INVALID_PHONE`, and the page advises correcting the number and adding it again. The corrected lead is then refused as opted out, so nobody is called. A lead that is itself marked do-not-call is shown correctly.
Fix: if the number can be read but not called, ask `findOptOut` first.

**5. Low, older, now more likely: an import stops a running campaign.** `services/campaign-service/src/routes/campaigns.ts:225-228`
Every import sets the campaign to `READY`, even if all rows are refused. *Run:* `RUNNING`, `COMPLETED` and `CANCELLED` all became `READY` after an import of one bad row. The worker then stops, and postponed calls of a completed campaign no longer start by themselves (*read*). The new notice on the page recommends "Upload CSV" while the campaign is running, and the result only says "No leads were imported".
Fix: change the status only if a lead was added and the campaign isn't running.

**6. Low, older, now more likely: adding an outreach recipient again calls the person twice.** `services/notification-service/src/routes/outreachSequences.ts:266-282`, `OutreachControls.tsx`
The unique rule covers sequence, email and phone, and Postgres treats empty emails as different. *Run:* the same phone without an email was saved twice. Each recipient gets its own call; the duplicate check covers only campaign leads (*read*). If the answer to a request is lost, the page says "could not be added. Please try again", although the recipients may be saved.
Fix: skip a phone that is already in the sequence, compared through the parser.

**7. Low, new: refused outreach lines after the first 100 disappear.** `OutreachControls.tsx` (`onSubmit`)
*Run:* of 150 refused lines, 100 stayed in the box. The other 50 were removed, and the message says to check the list. Fix: if some refused lines aren't listed, keep all the text that was sent.

**8. Low, older: large imports fail with advice that can't help.** `bundles/edge/src/index.ts:289`, `csv-import.tsx`
The gateway accepts 100 KB, about 2,300 rows (gateway *read*, size *run*). Above that the page says "Import failed. Please try again." Nothing is saved, and it doesn't look like a success. Without the gateway, 8,000 rows hit the 5 s limit of the transaction and were rolled back completely (*run*). Fix: say that the file is too large.

**9. Low: tests.** I made 45 breaks, one at a time; 36 were noticed. The nine others:
- **Tenant isolation, worth a test:** the Blacklist route taking the organisation from the request body, both for the check and for saving.
- Lead search logging the whole database error, and the demo route without `explanation`.
- **Five in the frontend, which has no tests for this:** wrong row number, refusals hidden, a refused Blacklist entry shown as added, `, ext 5` dropped from an outreach line, the import's explanation dropped. Stripping the phone in the CSV import is noticed.

## Answers

**1. Lost opt-outs.** Finding 1; finding 2 after a removal. Start, follow-up and the sweep still compare exact text, but the check at the dial decides, and lead search uses the same comparison as the dial. Texts such as `020 7946 0958`, `415-555-0101 / 415-555-0102` or `1 (415) 555-0101 (John 2)` are refused with a reason. Part 1 saved them, and by its digit comparison they blocked, so the message matters. For two numbers in one field it wrongly asks for a country code.

**2. Newly callable or stored differently.** None found. The import stores the same text as before for every accepted number, which the random test in the branch shows and which fails when I change it. Lead search and outreach keep the text as it was. The removed `requestSelfDemoCall` was not used anywhere, promised a call it never made and logged the full number.

**3. `INVALID_PHONE`.** *Run:* all 48 cases of `repeat-calls.check.mjs` pass; the unreadable leads get no call and the campaign completes. Neither a rerun nor Start picks them up, and each gets one call log and one audit row. If someone schedules a follow-up for such a lead, it is refused again (*read*). For opt-outs shown as unreadable, see finding 4.

**4. Tenant isolation.** Clean. *Run:* another organisation's campaign and sequence answer 404, like one that doesn't exist, and nothing is stored. Another organisation's Blacklist entry can't be deleted, isn't listed, doesn't count towards the limit and doesn't block. Without a login: 401.

**5. Hostile input.** *Run,* directly at the services:
- Empty rows, numbers, text, lists and objects as rows or phones are refused per row or with 400.
- 1.9 million empty rows take 0.1 s; the worst 10 MB import blocked the process for 0.5 s. The gateway allows only 100 KB.
- A `name` that isn't text makes the whole import fail with 500 and nothing is saved (older).
- The rows are read inside the transaction. Reading them before it would be better, but it isn't a problem at these sizes.

**6. Frontend.** React shows text from the file and the API as text; I found no raw HTML in the changed files (*read*). *Run:* row numbers stay right with empty lines, rows without a name, line breaks inside a cell, semicolons and tabs. Refused and failed imports are not shown as success. The phone goes to the server unchanged. The Server Actions send the session's token, and the services check it.

**7. Phone numbers.** None in new logs, audit rows or the lists of refused rows. `readAs` goes only to the person who typed the number. The import still answers 500 with the database's error text (older); the one I looked at had no number in it, and the page doesn't show it.

## What I ran
- Tests: calling 659, lead 136, campaign 356, notification 1,323, all pass. Root tests: five files fail only in my copy, because it isn't a git repository and lacks `Caddyfile` and `package-lock.json`; the rest pass.
- `opt-outs.check.mjs` (24 cases) and `repeat-calls.check.mjs` (48 cases) with my own Postgres and Redis: pass.
- The frontend typecheck passes.
- My own scripts against the real routes, about 30,000 random texts on the Blacklist, the fix for finding 1, and the 45 breaks.

**Not run:** a browser or a Next.js server, Postgres 15 (CI uses it), a real Vapi call, the gateway, the demo page and the smaller label changes.

## Summary
The refusals work: people see which number was refused and why, nothing new can be called, and customers stay separated. One thing should be fixed before the merge: for a few ways of writing a number, mainly short German and Austrian ones, the Blacklist page confirms the opt-out but the number can still be called. US and Canadian numbers in ordinary characters are not affected. The message for a full list should also stop suggesting that opt-outs be deleted. The rest can go to the backlog.

## After the review (main session)
- **1:** fixed, twice. Both text comparisons read country code + `0` + number as the number (leads marked do-not-call too), and the Blacklist page adds an entry for any number its saved text doesn't block. Case in `opt-outs.check.mjs`; the query is not slower with 300,000 rows.
- **2:** fixed. "Already blacklisted" needs an entry for that very number.
- **3:** the message no longer suggests removing entries. The limit can be raised with `BLACKLIST_MAX_ENTRIES`; its value is a decision for the user.
- **4:** fixed. A listed number is reported as an opt-out, also if it can't be called as written.
- **5:** fixed for an import that saves nothing. An import with leads still sets `READY`, which stops a running campaign: CAL-184.
- **6, 8:** CAL-184.
- **7:** fixed. Every refused line is listed.
- **9:** tests for the organisation and for `explanation`. The frontend has no test setup (CAL-184).

## Re-review
Commit `9d91bb9`. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS

Finding 1 is fixed: every number an accepted text can mean is blocked after the answer 201. Findings 2, 4 and 7 are fixed too, and 5 for an import that saves nothing. The two new notes are low and can go to the backlog.

**1. Low, new: with two entries for one text, one of them blocks nothing.** `services/lead-service/src/routes/blacklist.ts:85-93`
It needs unusual text, such as a footnote mark inside the number. US and Canadian numbers in ordinary characters get one entry.
- *Run:* `415-555²-0101` is saved as typed and as `+14155550101`. If the customer removes the second, the first stays on the page, but the number is no longer blocked. If they remove the first, the number stays blocked.
- *Run:* `+354 555²-1234` can mean two numbers. With `415-555-1234` already on the list, the second one gets no entry of its own, because the check accepts any entry that covers it. Once the other entry is removed, `+3545551234` is no longer blocked.

Fix: if the typed text doesn't block a number by itself, save only the number, not the text too. Check the new entry itself, not the whole list.

**2. Low, new: the same number can be added again and again.** `blacklist.ts:39-43`
The query returns any one matching entry. *Run:* with `415-555-1234` on the list, `+354 555 1234` was accepted three times. Twelve requests at once for one number saved nine entries. This only blocks more, but fills the list. Fix: look at all matching entries.

**Smaller points**
- `BLACKLIST_MAX_ENTRIES` isn't in any compose file, so setting it on the server has no effect until it is added there (*read*). A negative value would make every list full.
- Six breaks, five noticed. Saving the extra entry for another organisation isn't noticed; the code is correct, and one more check in that test would cover it.

### Your questions
- **Does the changed SQL block less anywhere?** No. Only country code + `0` + number is replaced, by country code + number, which contains the digits searched for. So any replacement leaves a match, overlaps included. *Run:* 32,984 comparisons of the old and new expression in Postgres, many with overlaps and North American numbers: none stopped blocking, 1,823 block in addition.
- **Tenant limits:** unchanged in both queries. *Run:* organisation B's entry doesn't block or show for A.
- **Time:** *run* with 10,000 entries: 9.6 ms for ordinary ones, 23 ms if full of replaceable digits, 31 ms with the slow character. One entry of 8 MB: 1.2 ms.
- **Blacklist route:** *run:* 1,237 accepted random texts, none lost. If the second save fails, the answer is 500 "could not be saved", and trying again completes it. With twelve requests at once, the number is blocked.
- **Order in `preflight`:** nothing becomes callable, because that branch always ends in a refusal. *Run:* a missing Blacklist, organisation list or platform list gives `compliance_check_failed`. An entry of another organisation doesn't change the reason.
- **An import that saves nothing:** *run:* `RUNNING` and `CANCELLED` stay as they are.
- **5,000 refused rows:** *run:* all listed, 0.9 MB, 18 ms. The gateway's 100 KB limit applies to the request, not to this answer (*read*).

### What I ran
- Tests: calling 660, lead 139, campaign 357, notification 1,323, and the phone tests in `tests/`: all pass.
- `opt-outs.check.mjs` (25 cases) and `repeat-calls.check.mjs` (48 cases) with my own Postgres 17 and Redis: pass.
- My own script against the built routes and `placeCall`, and the six breaks.

**Only read:** the compose files and the gateway. **Not run:** the other root tests, a browser, Postgres 15, a real Vapi call. The frontend didn't change.

### Summary
Safe to merge. The Blacklist page no longer confirms a number that can still be called, and the changed comparison only ever blocks more. What is left concerns unusual text or duplicate entries.
