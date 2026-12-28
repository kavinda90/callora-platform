# CAL-246 security review: number purchases are saved, and unused numbers are given back

Branch `cal-246-number-purchases`, commit 3c8f86f against `origin/main`. Reviewer: security-reviewer, 2026-12-27.
Plan: `docs/plans/CAL-246-number-purchases.md`. Earlier review: `docs/reviews/CAL-228-security.md`.

**Verdict:** FAIL (BLOCK), for finding 10 only: a check in CI doesn't know the new table. The fix is one line. With it: PASS WITH NOTES.
`NUMBER_PURCHASES_ENABLED` is `false` and no path buys a number. Findings 1 to 5 have to be closed before it becomes `true`.

*Run* means the branch's code in a throwaway copy, with the stand-in vendors of its own tests, or a private Postgres 17. *Read* means by reading only.
No real vendor was contacted, so how Twilio and Vapi really behave is not confirmed.

## Blocks the merge

### 10. Medium: CI's check of customer deletion fails on the new table
`tests/integration/org-deletion.check.mjs:183`, run by `.github/workflows/ci.yml:110`. *Read,* and its list compared with the schema by a script; the check itself was not
run. It fails on each table that isn't in `CLASSIFIED`, and `NumberPurchase` is the only one missing. `npm run test:all` doesn't run this check, so it stays green.
*Fix:* add it to `CLASSIFIED` as `notTenant`, with the reason: `name` keeps the id of a deleted customer, on purpose, until the number is given back and as a record after that.

## Before buying is switched on

### 1. Medium: a release can take away a number that another customer uses
`numberProvisioner.ts:338`, `:381`. *Run.* An operator gives a number to customer B by renaming it at Twilio. B's purchase job finds it, and both rows then hold the
same Vapi id. When customer A is deleted, the number rightly stays at Twilio, but line 338 still removes A's Vapi id. B's row stays `ACTIVE` and points at
nothing, so B can't call, and a new purchase job answers "already provisioned". Replacing a pool number has the same line, with the same result.
The test "given to another customer by hand: stays" looks only at Twilio, so it stays green.
*Fix:* before removing a Vapi id, check that no other `OrgVapiNumber` row that isn't `RELEASED` has it. In that test, also expect the number to be in Vapi.

### 2. Medium: after a change of the Twilio account, replacing a pool number buys one that is never used or reported
`rotatePoolNumber`, `:371-380`. *Run.* The new number is bought in the new account first. Giving back the old one then fails on every try, because it is in the
other account. The new number is paid for and never saved to the pool. Later tries find it again, so there is only one per pool row.
*Fix:* compare the account of the old purchases with the current one before buying.

### 3. Medium: the daily job doesn't see an interrupted replacement of a pool number
`findLeftNumbers`, `:452`, and `unsavedPoolNumbers`, `:428`. *Run.* The first leaves out every name that starts with `callora:pool:`; the second looks only for
`callora:pool::`. The new number of a replacement is called `callora:pool:<row>:<time>`, so neither finds it. A replacement that has used up its five tries is
silent. Only the weekly rotation would go on with it, and that runs only in `pool` mode. This is also why finding 2 isn't reported.
*Fix:* also report open purchases with such a name that are older than an hour, unless they are the number the pool row has now.

### 4. Medium: two filters that protect the pool have no test
*Run:* each of these changes leaves all 1169 tests of the service green. On Postgres, with two numbers in the pool, both gave back numbers in use.
- `:452` without the exclusion of `callora:pool:`: the daily job queues the whole pool for release, since pool organisations are `SUSPENDED` and so count as blocked. Both numbers were gone.
- `:376` with `pool:` instead of `pool:<row>:`: replacing one pool number gives back another row's. One of two was gone.

The code is right today, but a slip here can't be undone. The tests miss it because they never have two pool rows, and because their stand-in for "blocked" ignores the status.
*Fix:* a test with two pool rows, each replaced twice, that expects two numbers; and one where the daily job runs over a saved pool number of a `SUSPENDED`
organisation and returns nothing. As a second guard, let `releaseForOrg` refuse a row with the status `POOL`.

### 5. Low: if Twilio's list is more than ten minutes late, a number is still bought twice or forgotten
`:143-147`, `:177`, `:209`. *Run.* After ten minutes an empty list means "not bought". If the number shows up later, a customer has two, and the log says so only when they
leave. If they were already leaving, the purchase is closed and nobody looks again. The plan names the ten minutes as a choice; what is missing is a check afterwards.
*Fix:* let the daily job read Twilio's list once and report each `callora:` number without an open purchase.

## Can wait

### 6. Low: a deletion that is called off halfway leaves a number that doesn't work
`releaseForOrg`, `:326-329`. *Run,* for a failure at Twilio and for one while saving. The first try has removed the number from Vapi, or from both. If the deletion is called off before
the retry, the retry stops with "still a customer". The row stays `ACTIVE`, calls fail, and a new purchase job answers "already provisioned". It can happen today with
an old Vapi number too, but only if someone clears the deletion by hand within the 15 minutes of retries; no code does that.
*Fix:* save that a release has begun before the first vendor request. If the customer stays after that, finish the release, so that they can get a new number.

### 7. Low: a release queued for an unfinished purchase also takes a finished one
`:326`, `:465`. *Run.* The daily job means "blocked, and never finished", but the job it queues releases whatever a blocked customer has. If the customer pays, gets the number and is
blocked again before the job runs, a number in use is given back. This needs a release that is being retried, so it is rare. A customer who simply pays again keeps the number (*run*).
*Fix:* for a customer who is only blocked, stop if their row is `ACTIVE`, unless the caller asked for a full release.

### 8. Low: the pool button isn't in the queue, so it still competes for connections
`routes/internal.ts:64`. *Run on Postgres.* With a `connection_limit` of 2, a purchase and "add a pool number" at once both failed after ten seconds, before anything was
bought; the next try worked. With 5 both passed. The queue itself now does one job at a time, which closes the old finding 9 for customers.
*Fix:* set `connection_limit` for `io` (CAL-047).

### 9. Low: smaller gaps in the tests
*Run:* these changes also stay green in `numberProvisioner.test.ts` and `orgBlocked.test.ts`.
- `:149` without the comparison of Twilio's id. It keeps a number that was sold again apart from ours.
- `:174`, a number found without a saved purchase isn't saved, and `:177`, an empty purchase isn't closed.
- The lock of `releaseForOrg` and of `rotatePoolNumber` removed. Only purchases are tested for two at once.
- The queue's concurrency of 1, the pool route's 409 while a purchase is undecided, and the start of the daily job. The start in the `io` bundle was only read.
- A 429 no longer counted as a refusal (harmless: the next try would wait), and a 404 from Twilio no longer taken for "already gone".

## The findings of CAL-228

| Finding | Now |
|---|---|
| 2, bought twice or never given back | Fixed (*run*), apart from finding 5 |
| 3, interrupted pool purchase | Fixed (*run*): the next one goes on with it, one at a time |
| 5, numbers that nobody gives back | Fixed (*run*) for blocked and deleted customers. Cancelled ones are left to Kavinda, as planned |
| 6, another Twilio account | Fixed (*run*) for a release: an error, and the number stays ours. Not for a pool replacement: finding 2 |
| 8, "rotate" while buying is off | Fixed (*run*): 409, and the platform route passes it on (*read*) |
| 9, connections | Fixed for the queue (*read*); see finding 8 |
| 11, still a customer | Fixed (*run*); see findings 6 and 7 |
| Recheck: same digits in another pool row | Fixed (*run*): found by purchase and Twilio's id, not by digits |
| Recheck: renamed by hand | Fixed (*run*): given back, unless it has another Callora name; then it is reported |
| Lock's time limit without a test | Fixed (*run*): 100 seconds instead of 240 fails |

## Checked, no finding

- **Buying is off:** the constant is unchanged, and `acquireNumber`, the only way to `buyNumber` and `importNumber`, checks it first (*read*). The test that it ships as `false` passes.
- **Crashes and errors** (*run*): a failure before or after each vendor request, or while saving, ends with one number. A 5xx, a 408 and no answer all count as unknown and wait; a 4xx closes the
  purchase. An open circuit breaker (*read*) also counts as unknown: nothing was sent, so it only costs the ten minutes.
- **Retries run out:** the last of the five comes after about 15 minutes. If the purchase itself was made in a late try, the last one can still be inside the ten minutes (*read*).
  The daily job then reports it, or gives it back if the customer is blocked (*run*).
- **The daily job** (*run on Postgres*): it found the deleted customer, left an active one and the pool alone, and found nothing the second time. While buying is off, it already gives back old Vapi
  numbers of deleted customers. That is wanted: a deletion has no waiting period.
- **The lock:** the vendors' limits for the longest replacement add up to about 160 seconds, or 200 with two numbers under one name (*read*). Past 240 seconds the work would go on without the lock.
- **Migration** (*run*): Prisma's own difference between the old and the new schema is the same as the file, and after applying it to the old schema on Postgres nothing differs. It only adds, and the new
  column may be empty, so the old code keeps working. The deploy runs migrations before it starts the new code. The full chain of migrations was not run, because the private Postgres has no `vector`.
- **Secrets and personal data:** the logs hold our name for the number (an organisation id), Twilio's number id and counts. No key, and no phone number. `NumberPurchase` holds
  the account id, which is no credential, and Callora's own numbers.
- **Tenant isolation:** no new route. The changed ones are internal and keep their token check. Each query about a customer uses the id from the job.
- **Off limits:** a new migration only; no existing one, no workflow and no compliance code is changed.

Tests run: calling-service 1169 passed, root tests 1707 passed, typecheck of calling-service and the `io` bundle clean.

## Summary for Kavinda

One line is missing in an automatic check; after that this can be merged. It buys nothing, and the change to the database is safe to deploy. The main worries of the last review are solved: a purchase is written down first, an
interrupted one is found again, and numbers of deleted customers are given back every day.

Before you say yes to buying, five things are left. The most important: if someone moves a number to another customer by hand, deleting the first customer can stop the second one's calls.
In two rare cases Callora could also pay for a number that nobody uses or hears about. And the rules that protect the shared numbers need tests, because a mistake there can't be undone.
You also still have to decide when a cancelled customer's number is given back.

## After the review (main session)

- **Fixed on this branch:** 10.
- **Fixed in the next PR (`cal-246b-cancelled-numbers`):** 1, 2, 3, 4, 5 (the daily job reports such a number and gives nothing back), 7 (a number in use now only goes if the customer is deleted, or was cancelled 30 days ago), and most of 9.
- **Left:** 6 (no code calls a deletion off) as CAL-247, 8 with CAL-047, and from 9 the queue's concurrency, the pool route's 409 and the start of the daily job.

## Recheck

2026-12-27, security-reviewer. *Run* and *read* mean the same as above.

**`cal-246-number-purchases`, e9742fb: PASS WITH NOTES.** Finding 10 is closed. `NumberPurchase` is in `CLASSIFIED` as `notTenant`, with the reason, and a script finds no table missing,
unknown or listed twice (*run*). Nothing else in the code changed. The main session reports that the check itself passed on the next branch; I didn't repeat it.
Findings 1 to 5 are still open on this branch alone, so buying stays off.

**`cal-246b-cancelled-numbers`, cecfebf: PASS WITH NOTES.** The rule for who loses a number holds for every status, and buying is still off.
The one gap is a customer who pays in the middle of a release: finding 11, to be closed before buying is switched on.

| Finding | On `cal-246b-cancelled-numbers` |
|---|---|
| 1, 2, 3 | Fixed (*run*) |
| 4 | Fixed (*run*): both filters now have a test that fails without them. `releaseForOrg` also refuses pool rows |
| 5 | Fixed, by reporting (*run*); see finding 13 |
| 6 | Open, and no longer rare enough: finding 11 |
| 7 | Fixed (*run*) for a customer who is only blocked |
| 8 | Open, with CAL-047 |
| 9 | Partly: finding 14 |

### Who loses a number (*run on Postgres*)
All 36 combinations of six organisation statuses with five subscription statuses or no subscription at all, each once without a date and once with one that had passed:
- Only `CANCELED` or `SUSPENDED` together with a subscription that is `CANCELED` gets a date and is released. Without a date nothing goes, also when a release is asked for directly.
- For all others the old date is cleared. That includes customers **without a subscription**: `NOT` with the relation filter means what it says.
- A pool row with a date that has passed isn't listed, and stays.

### 11. Medium, before buying is switched on: a customer who pays while their number is being released is left with a dead one
`numberProvisioner.ts:371`, `:381`; `billing.ts:896`. *Run.* This is finding 6 in a normal case. A cancelled customer's release has removed the number from Vapi and then fails at Twilio. They
subscribe again before the retry. The retry stops with "still a customer", the row stays `ACTIVE`, and calls fail. A new purchase job answers "already provisioned", and by reading, billing doesn't
even ask for one, since the organisation still has a number. CAL-247 rates this low because no code calls a deletion off, but a cancelled customer can come back at any time. If the
vendor stays out of order, the gap lasts for days. It can happen with an old Vapi number too, if saving fails.
*Fix:* raise CAL-247 and require it before buying. Save that a release has begun before asking a vendor. Then always finish it, and queue a new number if the customer is active.

### 12. Low: someone who comes back and cancels again within a day doesn't get another 30 days
`:340`. *Run.* The date is only cleared by the daily job. If the customer returns and cancels again between two runs, the first date stays, and the number can go the next day.
*Fix:* compare with when the subscription ended, or clear the date when a subscription becomes active.

### 13. Low: what `reportUnknownNumbers` doesn't see
`:584`. *Run:* a second number with the same name while the open purchase has no Twilio id yet, and a number that was renamed by hand after its purchase was closed. *Read:* numbers in an earlier Twilio account.
More than 1000 numbers are reported as "not all were checked". A purchase without an id is itself reported after an hour, so the first case isn't silent.
*Fix:* report each name with more than one number. Name the other two cases in the plan.

### 14. Low: protections without a test
*Run,* these changes stay green in the two test files that cover numbers:
- `:149` without the comparison of Twilio's id. The new test "sold again to someone else, under any name" looks only at Twilio. Let it also expect that the other customer's number stays in Vapi, as was done for finding 1.
- `listNumbers`: an answer without a list taken for "none", and the message about more than 1000 numbers.
- The daily job without its call to `reportUnknownNumbers`.
- `removeFromVapi` counting rows that are already `RELEASED` as someone else's.

### Also checked
- **CAL-125 matters more now** (*read*). After 14 days overdue our own job sets both statuses to `CANCELED` without asking Stripe, and the 30 days count from there. A payment normally sets both back, since
  Stripe then reports the subscription as active. If the customer pays while that job runs, it can overwrite the newer status until Stripe's next event. Close CAL-125 before buying is switched on.
- **Billing** (*run*): a cancelled subscription no longer calls the route that never existed. A deleted customer's number is still released at once.
- **Old Vapi numbers** of cancelled customers go too, while buying is off. Their 30 days start with the first daily run after the deploy.
- **Logs** hold ids only, no keys or phone numbers.

Tests run: calling-service 1182 and billing-service 843 passed, root tests 1707 passed, typecheck of calling-service clean.

### Summary for Kavinda
Both parts can be merged. A cancelled customer keeps the number for 30 days, and one who pays, is overdue or comes back in that time keeps it. One thing is left before buying is switched on: if a
customer comes back at the very moment their number is being given back, they could end up with a number that doesn't work. Nobody tells a cancelled customer in advance that the number will go; you may want an email for that.

## After the recheck (main session)

Not looked at again by the reviewer:
- **Fixed:** 11 (CAL-247). A release is saved before a vendor is asked, so a customer who comes back halfway gets a working number; tested with each vendor request failing before and after it was done. From 14, "sold again" now also checks Vapi.
- **Left, Low:** 12 (someone who returns and cancels again between two daily runs keeps the first date), 13 (rare numbers that the daily report misses) and the rest of 14.
- CAL-125 has to be closed before buying is switched on.
