# CAL-228 security review: phone numbers from Callora's Twilio account, buying switched off

Branch `cal-228-twilio-numbers`, commit 6485686 against `cal-232-hide-call-costs`. Reviewer: security-reviewer, 2026-12-27.
Plan: `docs/plans/CAL-228-twilio-numbers.md`. Decision: `docs/decisions.md` D-023 (1).

**Verdict:** FAIL (BLOCK), for finding 1 only: two test files no longer load. The fix is one line in each.
While `NUMBER_PURCHASES_ENABLED` is `false`, no path buys a number. Findings 2 to 6 can lose money or a number once it is `true`, so they
have to be closed before that change, not before this merge.

*Run* means the branch's real code in a throwaway copy, with the stand-in vendors of its own tests, or a private Postgres 17 for the lock.
*Read* means by reading only. No real vendor was contacted, so how Twilio and Vapi really behave is not confirmed.

## Blocks the merge

### 1. Medium: two test files don't load, so 31 tests don't run
`services/calling-service/src/__tests__/crashGuard.test.ts:35`, `oauthCallbackXss.test.ts:35`. *Run, in the worktree itself.* Both replace `bullmq` without
`UnrecoverableError`. `NumberPurchasesOffError` (`numberProvisioner.ts:79`) now extends that class while the file loads, which fails. The
service's suite ends with "2 failed" files, although it says 1109 tests passed. These two files check that a crash doesn't stop the service, and
that the calendar page can't run foreign script.
*Fix:* spread the real module in both, `...(await vi.importActual<object>("bullmq"))`, as `orgClosedOther.test.ts` does here.

## Before buying is switched on

### 2. Medium: a purchase with an unknown result can be made twice, or never given back
`numberProvisioner.ts:128-129`, `:136`. *Run.* The search by name is the only memory of a purchase. If the purchase times out but Twilio did it, and
Twilio's list doesn't show it yet, the next job buys a second number with the same name; only one is saved, and nothing reports the other. A
release at that moment finds nothing, ends as done, and the number stays. The queue's one-minute wait doesn't prevent this: another Stripe event
starts its own job at once. Whether Twilio's list is ever late is not known; the tests assume that it never is.
*Fix:* save "purchase started" for the customer before the request. If there is such a mark without a saved number, and the list shows none, refuse
and try again until some minutes have passed; the same for a release. Report it when one name has more than one number.

### 3. Medium: a pool number whose purchase is interrupted is lost
`addPoolNumber`, `numberProvisioner.ts:323-343`. *Run,* for a failure of the purchase, of Vapi's list and of the import. The name holds the time and a
random part, so no later try can find the number. The admin tries again and buys a second one; the first is paid for every month and is in no
table. This path also has no lock and no retry, although the file's header and the plan say "same steps".
*Fix:* first look for a placeholder organisation without a number and go on with that one, under the lock.

### 4. Medium: replacing a pool number can give back another customer's number
`rotatePoolNumber`, `numberProvisioner.ts:301`. *Run.* The old number is found by its digits, whatever its name. If the first try gave it back but wasn't
saved, and a customer has got the same digits since, the retry deletes the customer's number at Twilio. It needs Twilio to offer a returned
number again within the 15 minutes of retries, so it is unlikely, but it can't be undone.
*Fix:* give it back only if its name starts with `callora:pool:`; otherwise report it.

### 5. Medium: numbers that nobody gives back
- *Run:* a number was bought, the import failed, and the customer is then blocked. The retry stops for good at `numberProvisioner.ts:215`; the number stays
  at Twilio, without a row.
- *Read:* the only caller of the release is `subscription.deleted` for a deleted customer (`billing.ts:676`). A customer who only stored a card can get a
  number too (`me.ts`, `/provisioning/start`). Deleted without a subscription, their number is never released.
- *Read:* for a cancelled customer, billing still calls `/internal/release-number`, which doesn't exist (`billing.ts:920`). That was accepted in CAL-070, when
  numbers came from Vapi. Now each one costs money every month.

*Fix:* when a blocked or deleted customer is refused under the lock, give back what has their name and was never saved. Release on every deletion.
Ask Kavinda when a cancelled customer's number should go. Add all three to the plan's list.

### 6. Medium: after a change of the Twilio account, a release reports success and gives nothing back
`numberProvisioner.ts:259-265`. *Run.* If the admin page holds another account, the number isn't in its list. That counts as "already gone": the row becomes
`RELEASED`, and the old account goes on paying. Nothing is logged.
*Fix:* keep the account SID with the number (needs a migration), or at least log an error and write another audit action when Twilio didn't have it.

### 7. Low: the plan says that a number costs the customer nothing, but its rental is reported to Stripe
`usageReporterWorker.ts:141-147`. *Read.* Each organisation with a number gets one `number_rental` unit an hour. What that costs depends on the price in Stripe,
which can't be seen here. The first number bought starts it.
*Fix:* correct the plan's step 6, and check that price before the first purchase.

### 8. Low: requests made while buying is off are forgotten
`numbersWorker.ts:31-34`. *Run.* The job ends as done. Customers who pay until then get no number when buying is switched on, and nothing lists them. The
signup and the admin's "rotate" button answer "queued" as if it would happen; "rotate" then fails in the worker and is reported as an error.
*Fix:* a step in the plan: list the paying customers without a number and queue them once. Answer 409 to "rotate" while buying is off.

### 9. Low: buying needs at least three database connections
`oneAtATime`, `numberProvisioner.ts:98`. *Run on Postgres.* The lock holds one connection while the work uses others. With a limit of one or two, two purchases at
once both fail after 10 seconds, before anything is bought. With three they pass, but one connection is left for everything else in `io`, for up
to 180 seconds.
*Fix:* set `connection_limit` to at least 5 for `io`, or give this queue a concurrency of 1.

## While buying is off

### 10. Low: giving back an old Vapi number now depends on Twilio
`numberProvisioner.ts:254-260`. *Run.* With the Twilio settings half filled in, a release of a `provider: "vapi"` number fails before Vapi is asked. With Twilio out of
order, Vapi's part is done but the row stays `ACTIVE`. After five tries, about 15 minutes, nothing tries again. Without any Twilio settings it works.
*Fix:* for a `vapi` row, finish and save Vapi's part first, then look at Twilio.

### 11. Low: a release doesn't check that the customer is still leaving
`releaseForOrg`, `numberProvisioner.ts:251`. *Run:* an active customer's number is released without a question. Its only caller today is a deletion, but an operator can
call one off while the job is being retried. Not new; it matters more now, because a number at Twilio may not come back.
*Fix:* under the lock, stop if the organisation is neither deleted nor blocked.

## Tests that prove less than they seem to
*Run:* each of these changes leaves every test that loads green.
- The worker's "skipped", the 409 of the pool route and the weekly rotation while buying is off. The code is right (checked with the shipped constant for
  the worker and the rotation), but no test would notice if it broke.
- The exact comparison of name and digits in `findNumbers`. "Another customer's number stays" passes without it, because the stand-in filters too.
  This comparison is what protects other customers if Twilio ignores the filter, so make the stand-in return everything.
- An answer from Twilio or Vapi without a list, and a Twilio setting that can't be read, treated as "none". The first two would mean a second purchase or import.
- The lock's time limit, set to one second. The lock itself is a stand-in: no test runs its SQL. It does work on Postgres (below).
- "The next try ends with one number" assumes lists that are never late (finding 2).

## Checked, no finding
- **Buying off:** every caller of `buyNumber` and `importNumber` goes through `acquireNumber`, which checks the constant; it is no setting. The old `purchaseNumber` is gone.
  Nothing is given back in a rotation either.
- **Lock** (*run on Postgres*): the second process is refused at once, other customers aren't, and it is free afterwards. Two keys with the same hash only
  make one wait. Past the 180 seconds the work would go on without the lock, but the vendors' limits add up to about 85 seconds for a purchase and 120
  for a rotation.
- **Deleted during a purchase** (*run*): the number is saved to the deleted customer; a release that waited for the lock then finds it. That holds only if a
  release is asked for (finding 5).
- **Names:** customer ids are 25 characters, so 64 is never reached. The 40 in Vapi is only a label; nothing is found by it.
- **Vapi's list** is read up to 1000 numbers. Beyond that an import fails and nothing is bought twice.
- **Secrets** (*run*): with each request failing, no key is in the error, its stack or the logs. Both error classes drop the vendor's request. Job data holds an
  organisation id and an area code. All reads go through `getServiceSecret`. The admin page shows the account SID, which is no credential, and not the
  key pair. The SID's form is checked before it becomes part of an address.
- **Removed route:** no caller is left in code. Job ids have no `:`, and a failed job no longer blocks later ones. "Buying is off" and "blocked" aren't retried; "busy" is.
- **Tenant isolation:** no new route for customers; the internal ones keep their token check. No migration, no off-limits file.

Tests run: calling-service (1109 passed, 2 files failed to load), billing-service (843) and platform-service (119) all passed, five root guards (353) passed,
calling-service typecheck clean.

## Summary for Kavinda
Nothing in this change can buy a phone number: the switch is in the code and every path checks it. It shouldn't be merged yet, only because two older
test files stopped working, which is quick to repair. Before you say yes to buying, findings 2 to 6 need fixing: in rare cases Callora could pay for a number
nobody uses, or give back a number that a customer is using. You will also have to decide when a cancelled customer's number is given back, and what
a number costs the customer.

## After the review (main session)

- **Fixed:** 1 (both files load and pass), 4, 10, and 7 to 8 in the plan.
- **Tests added:** the worker's "skipped", the 409 and the weekly rotation while buying is off; answers without a list; the stand-in no longer filters, so the client's own comparison is tested.
- **Filed as CAL-246,** required before buying is switched on: 2, 3, 5, 6, 8 (the "rotate" button), 9, 11, and the untested time limit of the lock.

## Recheck

Commit d1cd489, 2026-12-27, security-reviewer. Looked at `services/calling-service`, the plan, this file and CAL-246 in the backlog.

**Verdict:** PASS WITH NOTES. Findings 1, 4 and 10 are fixed and nothing blocks the merge. Buying must stay off until CAL-246 is done.

- **1, fixed** (*run in the worktree*): both files load; `crashGuard` passes 5 tests and `oauthCallbackXss` 26. The whole service: 29 files, 1144 tests. Typecheck is clean.
- **4, fixed** (*run*): a number whose name doesn't start with `callora:pool:` stays at Twilio and an error is logged. Two small cases are left. If another
  *pool* row has got the same digits since, its number is still given back. And a pool number renamed by hand stays paid for, with only the log line to say so,
  because the row then holds the new number. Do both with CAL-246.
- **10, fixed** (*run*): a live `vapi` row is released without asking Twilio, also with half filled in settings. Nothing bought is missed by that: a customer with an
  active `vapi` row never gets as far as a purchase, and saving a purchase sets the row to `twilio`. If a purchase after a *released* `vapi` row is interrupted,
  the release still looks at Twilio and gives the number back (tried with an extra test of mine).
- **Buying is still off:** the constant is `false`, and `acquireNumber` is still the only way to `buyNumber` and `importNumber`.
- **7, 8, 9, 11 and the rest:** the plan's steps 6 to 8 and CAL-246 hold everything that was left open, except the two tests below.

**The new tests** (*run*, by breaking the code they cover): they fail as they should for the pool's name check, Twilio not being asked for a `vapi` row, the worker's
"skipped", the 409, the weekly rotation, the comparison of name and digits, Twilio's answer without a list, and the purchase guards.

### 12. Low: two protections still have no test that notices
- **Vapi's answer without a list.** "An answer without a list isn't taken for none" stays green when Vapi's check is removed: `withoutLists` empties both vendors' answers,
  so the last step already stops at Twilio. *Fix:* a separate switch for Vapi, and expect "Vapi answered without a list".
- **A Twilio setting that can't be read** (`twilioClient.ts:47`). It was in the list above, but has no test and isn't in CAL-246. Taken for "not set", a release would end as
  done without looking at Twilio. *Fix:* one test where reading the setting fails with another error.

The code is right in both places, so this doesn't block. Add them here or to CAL-246.

**After the recheck (main session):** both tests of finding 12 added; the two leftovers of finding 4 are in CAL-246.
