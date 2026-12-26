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
