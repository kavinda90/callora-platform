# CAL-125 security review, part 2: cancelling at Stripe

Branch `cal-125-cancel-overdue`, commit f6de66c against `origin/main`. Reviewer: security-reviewer, 2026-12-27. Plan: `docs/plans/CAL-125-cancel-at-stripe.md`, decision D-025.

**Verdict:** PASS WITH NOTES. Nothing blocks the merge. Finding 1 is Medium, the others are Low. Findings 1 to 3 are worth fixing first: each is a few lines.

*Run* means the real route, service and `syncSubscription` in a copy, on the tests' in-memory database, with Stripe replaced by a stand-in. *Read* means by reading only.
Nothing was tried on Postgres or in Stripe's test mode this time. Part 1 tested the closing transaction on Postgres.

## What was checked

| Question | Result |
|---|---|
| Paid at Stripe, event lost | Not cancelled, and let in again if it is the stored subscription or a newer one with our metadata. Other cases: finding 1 (*run*) |
| First payment open, 13 days overdue, suspended, closed or being deleted when the request arrives | Nothing is cancelled (*run*) |
| Another organisation's subscription | Not cancelled. The ids come from the organisation's own row, and one marked as another's is skipped (*run*) |
| Checkout or plan change at the same time | Both refuse an overdue customer, and a checkout page lives 24 hours, so none can be open after 14 days (*read*) |
| `updatedAt` | Any change to the organisation moves it, so it can only delay the cancellation, never bring it forward (*read*). See finding 5 |
| The `deleted` event arrives before or during the closing | The event closes the account, and a second request does nothing (*run*). The job's own update then finds nothing to change (*read;* tested in part 1) |
| It arrives after the closing, or never | The job closes the account itself. A late event leaves it closed (*read*) |
| Lost answer or timeout | The account stays overdue. The next run finds nothing left at Stripe and closes it (*read;* the repeat *run*) |
| Job run twice at once | The second cancellation is refused by Stripe, looked up and counted as done (*read*) |
| The "paid" path | Doesn't reopen a suspended, closed or deleted organisation, also if that happens while Stripe is being read (*run*) |
| Internal route in `bundles/io` | Without the token or with a wrong one: 401 (*run* with the same order of routers). The token is required in both production compose files, and the job sends it (*read*) |
| Logs and answers | Only ids, fixed words and Stripe's type, code, status and request id. No Stripe text, key or personal data (*read;* Stripe's text also *run*) |

Tests: billing-service 867 passed, campaign-service 572 passed. Both typecheck.

## Findings

### 1. Medium: a customer can stay locked out while Stripe counts them as paid, and nobody is told
`services/billing-service/src/services/overdue.ts:58-66`. *Run.* The answer is `paid`, but the organisation stays `PAST_DUE`, every day again, in three cases:
- the subscription is `trialing` at Stripe, for example because an operator gave extra time there: the sync opens the account for `active` only;
- the paid subscription isn't the stored one and has no `organizationId`, for example because it was made by hand in Stripe: it isn't synced at all;
- the paid subscription is older than the stored overdue one: the sync keeps the stored one.

The customer pays and can't get in, or is never closed. The only sign is a warning in the log; in the third case there is also one `billing.two_live_subscriptions` audit row.
The job skips the customer without a word (`trialExpiryWorker.ts:165`).
*Fix:* after the sync, read the organisation's status again. If it is still `PAST_DUE`, call `reportError` and write one audit row, so that an operator looks at it. Don't open the account automatically.

### 2. Low: an account can be closed while a second subscription goes on
`overdue.ts:70-71`. *Run.* The customer has the stored subscription and one without `organizationId`, made by hand. The stored one is cancelled and the other request fails, so billing answers 502.
But Stripe's `deleted` event for the stored one closes the account, because the sync only looks for others with our metadata. The next run doesn't see a closed account, so the second subscription can go on charging.
With our metadata on both, it goes right (*run*): the account stays overdue and the job tries again.
*Fix:* cancel the stored subscription last. If another one fails, the account then stays open for the next run.

### 3. Low: the top-up's Stripe customer isn't looked at
`overdue.ts:48`, `:55`. *Run.* A first checkout uses the customer in `TenantProvisioning`, and only the checkout event copies it to `Subscription`. If all events of that checkout were lost, both ids in `Subscription` are empty.
Billing then answers `cancelled` while an active subscription exists, and the account is closed. It needs an overdue organisation whose events were all lost, which is rare, but lost events are what this check is for.
`GET /owed` already reads both customers.
*Fix:* list the subscriptions of both.

### 4. Low: a change in the last moment isn't seen
`overdue.ts:43-52`, `:70-71`. *Run.* The organisation is read once, before the requests to Stripe. If an operator suspends or opens the account in between, the subscription is still cancelled.
An account the operator had just opened is then closed by the `deleted` event. This normally takes a second or two, and longer when Stripe is slow.
A payment in that moment is the limit the plan already names. Nobody is told about it, and there is no refund.
*Fix:* read the organisation again just before the first cancellation, and stop if it is no longer overdue. For a payment, let an operator know if a cancelled subscription's last invoice is paid.

### 5. Low: "14 days" counts from the last change, not from the day the customer became overdue
`overdue.ts:51-52`, `trialExpiryWorker.ts:157`. *Read.* Each failed attempt by Stripe writes `PAST_DUE` again (`routes/billing.ts:766-773`) and so starts the 14 days anew. That is on purpose and is kind to the customer.
But with several attempts a month, and Stripe set to leave the subscription overdue after the last one, 14 quiet days may never come. The customer then stays locked out and is still charged when an attempt succeeds.
`docs/ops/DEPLOY_PROD.md` says "14 days after a customer becomes overdue".
*Fix:* correct that sentence, and write down which setting Stripe needs for the time after the last attempt. A separate date for "overdue since" would be exact, but needs a migration.

### 6. Low: after a lost answer there is no audit row
`overdue.ts:71-72`. *Run.* If Stripe cancelled but its answer was lost, `cancelledNow` is false and no row is written, although the plan promises one for each cancellation.
If the `deleted` event also closes the account first, the job writes no row either. The only trace is the comment at Stripe.
*Fix:* as in `cancelLateSubscription`: if the returned comment is ours and there is no row yet, write it.

### 7. Low: with a wrong Stripe key, everyone overdue looks finished
`overdue.ts:24-31`, `services/stripe.ts:116-127`. *Read.* "Stripe doesn't have it" counts as nothing left to charge. With a key of another account or of test mode, that is the answer for every customer.
The job would close all overdue accounts, while their real subscriptions go on.
*Fix:* if a stored subscription is unknown to Stripe, throw, or at least report it and don't close. The test "one that Stripe doesn't have" then changes too.

### 8. Low: some mistakes pass the tests
*Run:* 21 broken versions, 13 caught by the tests of the two services. A missing token is caught by `tests/internal-token.test.ts` (*run*). Seven pass everything I ran:
- syncing a paid subscription as a `checkout`, which could reopen a closed account: the most important one to test;
- ignoring a failed look-up of the stored subscription when no Stripe customer is stored, which would close the account without an answer from Stripe;
- treating `trialing` as unpaid, so that it is cancelled;
- syncing a paid subscription that isn't marked as this organisation's;
- writing an audit row although nothing was cancelled now;
- leaving out the job's 60-second limit;
- ignoring billing's HTTP status. This one is harmless today, because an error answer has no `result`.

The code is right in all seven.
*Fix:* one test for each of the first three.

## Summary

The order is right: Stripe is asked first, billing checks for itself that the customer is overdue, and a failure leaves the account as it was. I found no way to cancel another organisation's subscription, or that of a customer
whom Stripe already shows as paid when it is asked. The "paid" path doesn't reopen a suspended, closed or deleted account. What is left are rare cases. The one to fix first is a paying customer who stays locked out with only a
warning in the log. Next come cancelling the stored subscription last and looking at both Stripe customers, so that no account is closed while something can still charge. The test-mode check in
`docs/ops/DEPLOY_PROD.md` is still needed, because Stripe itself wasn't used here.

## After the review (main session)

Not rechecked by the reviewer.

- 1, 2, 3, 6, 7: fixed, each with a test.
- 4: the account is read again before each cancellation. A payment in that moment stays a known limit.
- 5: the deploy guide and D-025 now say that each failed attempt starts the 14 days again. An exact date would need a migration.
- 8: tests added for the first three.
