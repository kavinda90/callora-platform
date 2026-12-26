# CAL-097 part 1 — security review

Branch `cal-097-phone-optouts`, `53b4051..abbcbf2`. Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-097-phone-optouts.md`

**Verdict:** BLOCK

Two new problems must be fixed before the merge:
1. The organisation's do-not-call list now refuses entries it used to accept, and those people are then called.
2. One customer can stop every customer's calls with a single Blacklist entry.

Both fixes are small. I tried both in a scratch copy and they work.

The core holds. I found no path to a Vapi call that skips the check, and no opt-out saved during the claim that was missed. Consent and tenant isolation are intact. No off-limits file, migration or dependency is touched.

"Run" means I ran it against the built services, a real Postgres 17 and a fake Vapi. "Read" means I only read the code.

## Fix before the merge

**1. High (legal, TCPA), new: opt-outs that used to block are no longer saved.** `services/calling-service/src/routes/compliance.ts:38-41` and `:158-165`
The old code kept only the digits, so any text around a number was harmless. The parser refuses such text. That is right for a number we want to call, but wrong for one we must not call.

*Run:* the same CSV on old and new code, then a call to each number written normally:

| Entry in the list | Old code | New code |
|---|---|---|
| `'4155550101` (Excel's apostrophe), `tel:+14155550101` | blocked | **called** |
| `4155550101 (cell)`, `415-555-0101 mobile`, `Tel. 415 555 0101` | blocked | **called** |
| `4155550101;`, `415_555_0101`, `4155550101 ext.` | blocked | **called** |
| an invisible zero-width space after the number | blocked | **called** |

The import answers 200 with `imported: 2, skipped: 9`. It gives reasons for the first 100 refused rows, but this list has no page, so only an API client that reads them would notice. Adding one number answers 400, and that number is called too.
The plan does list `... mobile` as refused. But it also says that no new number becomes callable and that every other change adds a reason to refuse. Neither is true here.

Fix: in these two routes, if the parser refuses the text, parse its digits and `+` alone, as the old code did. Refuse only if that fails too. *Run:* all eleven test rows then block. Do the same for the Blacklist page (task 4) and the platform page (task 6).

**2. High, new: one Blacklist entry can stop all customers' calls.** `shared/src/blacklist.ts:16`
Postgres `normalize()` takes quadratic time on a long row of combining accents. `POST /api/blacklist` accepts any text up to 10 MB (`services/lead-service/src/app.ts:19`, `routes/blacklist.ts:22-37`), and every call now normalises every entry.

*Run:*

| Accents in one entry | Time for one check |
|---|---|
| 10,000 | 0.17 s |
| 40,000 | 2.6 s |
| 80,000 | 10.5 s |
| 140,000 (280 KB) | 32 s |

- Customer A saved the 280 KB entry through the real route and asked for six calls. With five database connections, customer B's call then failed after 10 s because no connection was free. On the old code the same test took about 0.1 s.
- The queries went on in Postgres after the service had stopped.
- `io` also runs billing and notifications and saves spoken opt-outs, so those would wait for a connection too (*read*).

Fix: compare `normalize(left("phoneNumber", 256), NFKC)`, and the same for `"phone"` in `compliance/optOut.ts:32`. *Run:* the attack then has no effect and `opt-outs.check.mjs` still passes. Also refuse more than 64 characters when an entry is saved. Add a test with a long row of accents.

## Other findings

**3. Medium, new: going back to the old code can call people who opted out.** `compliance.ts:42-43`; plan, "Risks and rollback"
The old code stored `+1 415 555 0101 ext 5` in the same wrong form in which it dialled it, so the two matched. The new code stores the correct number, which the old code doesn't compare with its wrong one.
*Run:* opt-out saved by the new code, lead typed the same way, call by the old code: dialled, both for `ext 5` and for `+44 (0)20 ...`. With the opt-out saved by the old code, both were refused. Plain numbers and `001...` stay refused.
The plan's "Data needs no change" is therefore wrong. Fix: save the hash of the old form as well when it differs, or write in the rollback steps that calling must stay off until those leads are checked.

**4. Low, new: a longer number on the platform list blocks a shorter one for everybody.** `optOut.ts:52-74`
*Run:* `+493012345678` on the list blocks `+4930123456`. This only ever blocks too much, and `+1` numbers have a fixed length, so it matters only for calls abroad. Add it to CAL-173.

**5. Low, new: the check is slower than planned.** `services/callClaim.ts:239-252`
*Run* with 300,000 leads (12,000 opted out), 20,000 Blacklist entries and 300,000 platform entries: 65 ms per check. The plan measured its parts at 24 to 30 ms and 17 ms. Sixty calls of one campaign at once all succeeded, but took 4.8 s, close to the 5 s limit of a transaction. A normal run calls one lead at a time, so this needs no change now. Over the limit, the call is refused and nothing is charged.

**6. Low, partly older: some foreign numbers have two valid forms.** `shared/src/phone.ts:64-107`
Mexico (`+52 1 55...` and `+52 55...`) and Argentina (with and without the 9) are read as different numbers, so an opt-out for one may miss the other. A Russian number typed at home as `8 495...` is refused. *Run* for the parser only. Add it to CAL-173 with the check of the country list.

**7. Low, older: an opt-out can get lost if the call isn't saved yet.** `services/callSignals.ts:188-198`
If the event's number has no `+`, nothing is saved (*run*), and the log doesn't say so. Read the number with the parser in `routes/webhook.ts:104-106` and log when there is none.

**8. Low, older: answers that say too much.**
- A refused demo call names the list, for example `dnc_platform:call_hard_stop:stop_calling`. One customer can so learn that a person asked another customer to stop (`routes/demo.ts:264`, *read*).
- The do-not-call routes answer 500 with the database error's text, which can quote its arguments (`compliance.ts:53` and `:190`, *read*).

**9. Low: tests.** I made 46 breaks, one at a time; 39 were noticed. The seven others:
- **Worth a test:** the phone number or the database error's text in the new log line (two breaks); do-not-call entries without an organisation, which apply to all.
- **Harmless:** the second check outside the transaction, the prefix check after the range, and two conditions in `preflight` that `findOptOut` or the comparison with the dialled number also covers.

## Answers

**1. Still called after an opt-out?** Only through finding 1, and finding 3 after a rollback.
- *Run:* all forms in the plan's table on all four lists; campaign, follow-up, postponed, outreach and demo calls; an opt-out saved while the claim waits, for each list.
- *Run:* each of the Blacklist, organisation and platform lists missing, a list locked during the claim, no hash secret: always 503 and no call. The leads query failing is covered by the unit tests.
- *Run:* a missing or wrong organisation id is refused.
- *Read:* `createCall` has two callers, `placeCall` and `initiateCall`. Both check twice.
- The known gap remains between the last check and the request. For a demo call it includes the charge.

**2. Newly callable or dialled differently?** No number is dialled differently: 4 million random texts gave 769,522 callable numbers, all equal to what the old code dials (*run*). Newly callable: only finding 1. Consent is still only the called lead's own; another lead's consent for the same number is refused (*run*).

**3. Tenant isolation.** Clean. Both raw queries are parameterised and limited to the organisation, and so is the hash lookup, apart from the entries meant for all. Removing any of these limits fails the tests. Between customers only the platform list acts, as intended; see findings 4 and 8.

**4. The check in the claim.** *Run:* after a refusal there is no attempt, no usage and the lead is as before; the campaign worker then sets `SKIPPED_DNC`.
- A list locked for 7 s gives 503, and the next try succeeds.
- A campaign locked for 6.5 s gives 500 with nothing claimed.
- All 48 cases of `repeat-calls.check.mjs` pass, those of CAL-081 and CAL-164 included. I found nothing weaker.

**5. The event's number.** It is used only after the signature check, so a customer can't choose it, and I found no route that changes a lead's phone (*read*). The event's and the lead's number are saved separately, so one failing doesn't stop the other. Exception: finding 7.

**6. Hostile input.** *Run:* at most 12 µs for one text in the parser. An import of 10,000 hostile rows takes 0.16 s and pauses the process for at most 0.12 s. In SQL: finding 2.

**7. Phone numbers in logs.** None in full in the output of my race and failure runs. The log line `allowed` shows the last four digits, as before. Audit rows and the import answer have none. `readAs` goes only to the person who typed the number.

**8. Rollback.** Not fully safe: finding 3.

## What I ran
- calling-service tests (656), `tests/phone.test.ts` and `tests/phone-formatters.test.ts` (81), `opt-outs.check.mjs` (23 cases), `repeat-calls.check.mjs` (48 cases): all pass.
- My own scripts against the old and the new build, and the 46 breaks. My first round of breaks was invalid because of a mistake in my script, so I repeated all of them.

**Not run:** the other services' tests, Postgres 15 (CI uses it), a real Vapi call, the frontend. Parts 2 and 3 of the plan aren't built.

## To confirm
The code follows the plan's recommendations for decisions 1, 2, 3 and 5. I found no record in `docs/decisions.md` that they were approved.

## Summary
Don't merge yet. The new check does what it should: an opt-out now holds in every planned form, on every kind of call, and up to the moment of the claim. But the stricter reading was also applied to the do-not-call list itself, so entries such as `4155550101 (cell)` that blocked calls until now are dropped and those people are called. And one prepared Blacklist entry can stop calls for all customers. Both need only a few lines and a test. Correct the rollback section too. The rest can go to the backlog.

## After the review (main session)
- **1:** fixed. Opt-out lists and spoken opt-outs use `parsePhoneToBlock`: if the text can't be read, its digits alone are. Tasks 4 and 6 must use it too. Dialling still uses `parsePhone`.
- **2:** fixed. Both queries normalise at most 256 characters, and the Blacklist page refuses more than 64. `opt-outs.check.mjs` has a 280,000-character entry.
- **3:** the plan's rollback section is corrected; it says what to do before a rollback.
- **4:** accepted, it only blocks more.
- **5, 6, 7, 8:** filed as CAL-183.
- **9:** tests added for the log line and for entries without an organisation.

## Re-review
Commits `24fd110` and `fd57b9c`. Reviewer: security-reviewer · 2026-12-25

**Verdict:** PASS WITH NOTES

Both blocking findings are fixed as reported. What is left needs unusual text (note 1) or hours of prepared requests (note 2). Both have one-line or two-line fixes, which I'd still make in this PR.

**1. Low, new: a few entries that used to block still don't.** `shared/src/phone.ts:113-118`
*Run,* the same CSV on old and new code, then a call to each number:

| Entry | Old code | New code |
|---|---|---|
| `(cell)`, `tel:`, apostrophe, zero-width space, `mobile`, `ext.` | blocked | blocked |
| `+14155550101²` (a footnote mark) | blocked | refused with a reason, then **called** |
| `+442079460958²` | blocked | saved as `+4420794609582` without a warning, then **called** |
| a cell over 64 characters with the US number at the end | blocked | refused with a reason, then **called** |

- NFKC turns `²`, `①` and `½` into digits, and only the first 64 characters are read. A foreign number cut off at character 64 can be saved as a shorter, wrong one (*run* for the parser only).
- With an extension mark inside a foreign number, such as `+44 20 7946 x0958`, the shorter `+44207946` is saved (*run* for the parser only).
- Spoken opt-outs: the lead's own organisation stays blocked in all twelve texts I tried. For a US number with `²`, or after 64 characters, the platform list misses it if the event carries no number either. The new code doesn't dial such leads, so this concerns only calls made before the deploy.
- Without such digits and up to about 40 characters, 2.7 million random texts gave 2,490 differences, about 0.1%. The examples I looked at were all foreign numbers with an extension mark inside them.

Fix: also save what `parsePhone(raw.replace(/[^0-9+]/g, ""))` reads, if it differs. That is the old reading, so nothing is lost: with it, 5.5 million random texts gave no difference (*run*).

**2. Medium, new: many hostile entries can still slow everybody down.** `shared/src/blacklist.ts:17`
One entry is now harmless: 50 rows of 2 million characters take 14 ms. But `U+FDFA` becomes 18 characters, so 64 of them cost far more than a phone number.

| 20,000 entries | One check |
|---|---|
| normal numbers | 0.02 s |
| 64 accents | 0.16 s |
| 64 × `U+FDFA` | 1.8 to 5 s |

*Run* with those 20,000 entries and five connections: during six calls of customer A, customer B's call failed after 7 s. At least one call was made without its result being saved; the CAL-081 sweep then marks it unknown and it isn't repeated (*read*).
Saving 20,000 entries takes one user almost three hours at the gateway's 120 requests a minute, so it is slow and easy to see. There is no limit on the number of entries.
Fix: `'[^0-9]+'` instead of `'[^0-9]'` in both queries makes it about six times faster (*run*: 5.1 to 0.9 s). In part 2, also refuse text that is longer than 64 characters after NFKC, and limit the entries per organisation.

**3. Low, new: the rollback step can't be followed as written.** Plan, "Risks and rollback"
It says to mark leads "whose phone has an extension or a `(0)`". The campaign import strips the text, so such a lead is stored as `+141555501015` or `+4402079460958`, with neither visible (*read*, `campaign-service/src/routes/campaigns.ts:171-172`). Say instead: every lead that `parsePhone` doesn't call callable, and again for leads added after the rollback. The sentence "Also, and old code doesn't call..." is also broken.

**4. Low: tests.** Of 12 breaks, 9 were noticed.
- Not noticed: `parsePhoneToBlock` without NFKC, and without its 64-character cut. Add both with note 1.
- The third is harmless: `parsePhoneToBlock` used for dialling. Its fallback always says `callable: false`, so the call is still refused.

### Your questions
- **Can `parsePhoneToBlock` block a wrong number in a way that matters?** Only the foreign cases in note 1, where the harm is the right number not being blocked. Otherwise it reads the same digits as the old code, and refuses two numbers in one text.
- **Does anything that dials use it?** No (*read*). Its only users are the two do-not-call routes and the spoken opt-out. `preflight`, `findOptOut` and the demo route use `parsePhone`.
- **Digits after character 256?** No opt-out that worked before is lost. New Blacklist entries have at most 64 characters, and older long ones only ever matched by exact text. A lead with such a long phone isn't callable. A long entry saved before this change must be typed again.
- **Other fields that reach `normalize()` or the pattern?** Only `Blacklist.phoneNumber` and `Lead.phone`, both cut at 256. A customer can't mark a lead do-not-call; only a spoken opt-out does (*read*). In JavaScript, a text of 10 million characters takes 2 ms.
- **The 64-character limit** works and also refuses objects and numbers, which gave a 500 before. The page still accepts text without a number, such as `x`, and answers with success; that is task 4.
- **Findings 4 to 9:** filing 5 to 8 as CAL-183 and accepting 4 is fine. The tests for 9 are there and pass.

### What I ran
- calling-service (659), lead-service (108) and phone tests (94), and `opt-outs.check.mjs` (24 cases): all pass.
- Old and new calling-service against Postgres 17 with a fake Vapi: twelve typed texts through the import and through a spoken opt-out. About 5.5 million random texts through the parser. The query times and the 12 breaks.

**Not run again:** `repeat-calls.check.mjs`; in the dial path only the two queries changed. Not run at all: Postgres 15, a real Vapi call, the frontend.

### Summary
Safe to merge. Opt-outs with ordinary text around the number are saved again, and one prepared entry no longer stops other customers' calls. I'd add the old reading of the digits and the `+` in the pattern before merging, since both are tiny, and correct the rollback step. The limit on the number of entries belongs in part 2.

## After the re-review (main session)
- **1:** fixed. `phonesToBlock` replaces `parsePhoneToBlock` and also returns the number older code read from the bare digits. A seeded test over 100,000 random texts finds none that the old code blocked and this misses.
- **2:** `'[^0-9]+'` in both queries. The limit on the number of entries and the check after NFKC are in task 4 of the plan.
- **3:** the rollback text is corrected.
- **4:** tests added for the NFKC step; the 64-character cut is gone.
