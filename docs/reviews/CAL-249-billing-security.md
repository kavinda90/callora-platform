# CAL-249 security review: isolation check for billing-service

**Verdict: PASS WITH NOTES**

Branch `cal-249-billing-isolation` (182fe83, PR #155) compared with `cal-249-calling-isolation`. 2026-12-27.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

I found no leak between customers in billing-service. The findings are gaps in the tests and one weak spot in how the internal routes are protected.

## Findings

1. **Medium, run. No test proves for whom a checkout page is made** (`services/billing-service/src/services/stripe.ts`, `_doCreateCheckout`). The webhook gives the paid plan to the organisation named in the page's details. In the check, every customer already has a running subscription, so `POST /checkout` always ends at the portal and never makes a page. I made the page name another organisation: all 876 unit tests of the service passed, for each of the places where it is named, and so did the check (tried for one of them; it never makes a page). Today's code is right. Fix: a case where neither customer has a subscription, which compares the customer and the organisation in all three places of the request. I tried such a case: it passes now and fails with the mistake.
2. **Low, run. The stand-in hides a list of everybody's checkout pages** (`tests/integration/billing-isolation.check.mjs`, `GET checkout/sessions`). It always answers with an empty list. Without the customer filter, a checkout would close other customers' open pages, and the check passes. The unit tests do catch it (15 fail). Fix: keep the pages in the stand-in and list all of them when no customer is named. The case from finding 1 then covers this too (tried).
3. **Low, run. A Stripe request can go unrecorded** (`tests/integration/_isolation.mjs`, the `fetch` stand-in). If `vendorAnswer` itself throws, the request is in neither `vendor` nor `unexpected`. This happens for a list of subscriptions without a customer. If the service also swallows the error, the check passes. In `/checkout` the same mistake is caught, because the route then answers 500. Fix: count a throw as `unexpected` (tried: the mistake is then caught).
4. **Low, run. Nothing tests that a card Stripe refuses isn't stored** (`services/billing-service/src/routes/billing.ts`, `POST /credits/payment-method`). See question 2. With the refusal ignored, or the attach step removed, the check passes; with the refusal ignored, all unit tests pass too. Fix: one unit test where attaching is refused, and then neither the default card at Stripe nor `defaultPaymentMethodId` changes.
5. **Low, run. billing-service's internal routes are protected only by the order in the io bundle** (`bundles/io/src/index.ts:79-80`). billing-service doesn't check the token itself. In io, a request passes calling-service's router first, and that one refuses it. With the two lines swapped, billing's internal routes answer without a token. core has its own check on `/internal` and a test for it (`tests/email-size-route.test.ts`); io has neither. The new comment in `_isolation.mjs` ("For the others the bundles do it in production") is therefore true for billing only by this order. Fix, under CAL-082: the same check in io as in core, and a test for a billing route.
6. **Low, run. Idempotency keys aren't compared.** Stripe answers a repeated key with the first answer, or refuses it; the stand-in ignores keys. A top-up key without the organisation passes the check, but 3 unit tests fail. A plan-change key without the subscription passes both. Today's keys are right. Fix: let the stand-in fail when a key comes back for another customer, or add a unit test for the plan-change key.
7. **Note, run. The two known misses in `POST /sync`.** The first subscription read is now caught in my run (10 cases fail) when it returns the first row of the table. This depends on which row the database returns first, so don't count on it. I didn't repeat the organisation status; it is a single word, not another customer's data.
8. **Note, read.** The webhook line in `ELSEWHERE` names no test. `stripeWebhook.test.ts` and `stripeEvents.test.ts` are the right ones.

## The questions

1. **Can the Stripe stand-in hide a leak?** Yes, in the four ways of findings 1, 2, 3 and 6. Otherwise it is sound: its answers come from the ids in the request, an unknown request fails the check, and every id of B's in a request for A is found. Invoices and subscriptions without a customer filter, a wrong portal customer and a wrong organisation on a top-up are all caught (run).
2. **Is A's own card sound in the payment-method case?** Yes. Our code needs no check of its own: it attaches the card to the caller's customer first, and Stripe refuses a card that belongs to another customer. The error ends the request before anything is stored (read; Stripe's behaviour from its documentation as I know it, not tried against Stripe). A later charge names the customer and the card together, so Stripe checks again. What is missing is the test in finding 4, because the safety rests on that order.
3. **Leaks that the check can't see?** I found none (read).
   - Signed-in routes take the organisation from the token everywhere, and Stripe ids only from that organisation's rows.
   - The webhook checks the signature first; without that check, 10 unit tests fail. It takes the organisation from details that only our server writes, or from the unique stored customer. Credit needs a saved attempt of the same organisation. Removing the organisation filter in `credits.ts`, `subscriptionSync.ts`, `overdue.ts`, the failed-payment lookup or the meter cache fails unit tests (run).
   - Internal routes trust the caller to name the organisation. See finding 5 and CAL-082.
   - The hourly workers act on each row's own organisation.
4. **Can a case pass wrongly?** Not the ones you asked about.
   - `without` takes only its own change as the new start. The case before it only reads. It gives the rows back after a failure too.
   - Plans: with a plan already in the database, the check passes and leaves that plan alone. After a crash in the second customer's seed, and after a failure inside `without`, no rows of the check stay, except one `KeyAccessLog` row for each run (known).

## The fixes in #154

They are right. All run on this branch:

- `middlewareOn` with numbers: one more handler on `/api/vapi` fails the check, and so does a listed handler that is gone.
- The `keep` cases: with the unchecked body passed on to the database, 11 cases fail.
- `asksForInternalToken`: one route placed before the token check fails the right case. With the check switched off, or any token accepted, the check fails as well, but only because it runs into its 100 seconds: a route then waits for Redis. The message names no route, and the rows of that run stay in the database. Optional: a time limit of a few seconds on these requests.

## Tests run

- All five checks pass on the unchanged copy (billing: 13 requests on 12 routes).
- 13 mistakes in billing-service against the check: 5 caught, 8 not. One of the 8 is the webhook's signature, which the check leaves to the unit tests.
- 12 mistakes against the 876 unit tests: 8 caught, 4 not (findings 1, 4 and 6).
- 6 mistakes in calling-service for the #154 fixes: all caught.
- CI on #155 is green.

## Summary for Kavinda

This check shows on a real database that one customer can't see or change another's plan, invoices, card or credit. I found no leak in billing-service, so the pull request can be merged. The gap to close first is the first checkout: the code is right, but no test would notice if a customer's payment were booked to another customer. The other notes are small. The fixes from the last review work.

## After the review (main session)

Not rechecked by the reviewer.

- **1, 2:** fixed. A new case where neither customer has a subscription makes a checkout page and compares the customer and the organisation in all three places. The stand-in keeps its pages and lists everybody's when no customer is named. Each of the four mistakes was made on purpose and noticed.
- **3:** fixed. A stand-in that throws counts as an unexpected request.
- **4, 6:** fixed with unit tests: a refused card is neither used nor stored, and the plan-change key names the subscription. Both fail with the mistake.
- **5:** added to CAL-082 in the backlog.
- **8:** fixed.
- **#154, slow failure:** each request of the checks now gives up after 20 seconds.
