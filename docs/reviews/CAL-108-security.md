# CAL-108 — security review

Branch `cal-108-one-subscription`, commit be8a369 vs origin/main (f98f17a) · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-108-one-subscription.md`

**Verdict:** PASS WITH NOTES

The usual case is closed: a subscriber gets the portal, and a second page closes the first. Two rare races still allow two subscriptions (3 and 4). Findings 1 and 2 are new with this branch and small, so fix them before merging. No off-limits file, migration or dependency changed. *Run* means I ran it against the branch's fake Stripe; everything else is by reading.

## Before merging

### Medium
**1. The switch adopts a subscription that isn't ours to adopt.** `services/billing-service/src/lib/subscriptionSync.ts:69`.
It takes any live subscription of the Stripe customer and doesn't look at `metadata.organizationId`. The webhook ignores subscription events without that metadata (`routes/billing.ts`, `if (!organizationId) return`).
*Failure, run:* the stored subscription ends, and the customer also has one an operator made in Stripe's dashboard, without metadata. We switch to it. When that one is cancelled, its event is ignored: the organisation stays `ACTIVE` and keeps its number without paying. `/sync` would correct it, but only if the customer uses it.
*Also run:* a subscription whose metadata names organisation B is stored for A. This needs both on one Stripe customer, which only an operator can cause. If B's row already holds it, the unique index should refuse the write, so A's event fails on every delivery.
Fix: keep only `o.metadata?.organizationId === organizationId` in the filter, and test both cases.

**2. An organisation with two Stripe customers can no longer add a top-up card.** `services/billing-service/src/routes/billing.ts:256`, used by `/credits/setup-intent`.
The function now returns the subscription's customer first. `/credits/payment-method` and `/credits/topup` still use the one in `TenantProvisioning`.
*Failure, run:* the setup intent was made for `cus_sub`, and the card was then attached to `cus_topup`. The real Stripe should refuse that, because confirming the setup intent has already attached the card to `cus_sub` (from knowledge of Stripe, not run). The customer can't add or replace the card. Before this branch both steps used the same customer. The saved card itself still works.
Fix: for the setup intent, use the `TenantProvisioning` customer if there is one. Test an organisation with two.

## Before go-live

### Medium
**3. Two admins at once still get two customers, and can pay twice.** `services/billing-service/src/services/stripe.ts:192`, `routes/billing.ts:260`.
The idempotency key contains the email, so it differs per admin, and the last save wins.
*Failure, run:* two admins of a new organisation press "upgrade" together. There are two customers, each with an open page, and only one is saved. Neither request sees the other's page, so both can be paid. This misses plan criterion 4.
The same key has two more problems, by reading: Stripe repeats the first answer for a key for 24 hours, a 500 too, so one Stripe failure can block that admin's first checkout and first top-up for a day. And an email address is personal data, which doesn't belong in a key.
Fix: drop the key. Save the customer only if none is saved yet (create the row, or `updateMany` where `stripeCustomerId` is null), then read the row again and use what it holds. An unused empty customer in Stripe does no harm.

**4. A page paid while another request creates its own page leaves both.** `services/billing-service/src/services/stripe.ts:228-236`.
Subscriptions are only checked before the page is created. Afterwards a page that can't be closed counts as "the other request has just done it", but it may have been paid.
*Failure, run in two forms:* request B has found no subscription and is creating its page; request A's page is paid meanwhile, or just as B closes it. B still returns an open page beside a running subscription. This misses plan criterion 3. The window is normally about a second, but the create call may wait up to 80 seconds (the Stripe library's default).
Fix: after the closing loop, list the subscriptions again. If one is running, close the new page and return null.

### Low
**5. Ten of 19 undone fixes aren't noticed by the tests** (*run*, the whole billing suite). These can be removed or reversed with every test green:

| Change | Why it matters |
|---|---|
| Old checkout idempotency key put back | Criterion 7: the closed page comes back |
| Customer created without a key | "Two first requests at once" passes by timing; it doesn't force the race |
| Customer not saved | The fake's key hides it |
| `TenantProvisioning` customer before the subscription's | Checkout would miss the running subscription |
| Rate limit removed | |
| Switch may lift a `CANCELED` organisation (`"active"` for `"none"`) | Wrongly active |
| Oldest chosen instead of newest | |
| `created` returned instead of `newest` | A request can answer with a closed page |
| Every error while closing swallowed | A second page can stay open |
| Filter on subscription pages removed | |

The other nine are caught. Fix: let the fake keep answers per checkout key, force the customer race with a barrier, and add a case for each row.

**6. The newest live subscription wins over a paid one.** `subscriptionSync.ts:70`.
*Failure, run:* the stored one ends, an older one is active and a newer one overdue. We switch to the overdue one and the organisation becomes `PAST_DUE`, although it pays for the other. It needs three subscriptions.
Fix: sort active and trialing ones first, then by date.

## Later

### Low
**7. A double click can answer 500.** `stripe.ts:224`. Two requests that close the same old page: one gets a page, the other `Internal server error` (*run*). The upgrade form shows the last answer, which can be the failed one. Trying again works, and nothing is charged. Fix: on "can't be closed", go on to the subscription check, and stop only if the page is `complete`.

**8. The switch is skipped while no customer is stored.** `subscriptionSync.ts:67`. `customer.subscription.created` stores the subscription without a customer, until the checkout event arrives. If the subscription ends in between, the customer is cut off although another one is live (*run*). Fix: use `sub.customer` when the row has none.

**9. Pages opened before this version aren't closed.** They have no customer, so they aren't listed, and stay payable for up to 24 hours. We aren't live, so there should be none. If this is ever deployed over live customers, close all open pages first.

## Checked, no finding
- **Money:** no new charge. The checkout and portal calls are the existing ones. The plan's accepted limits (portal plan changes, CAL-204) stand.
- **Blocked from paying:** overdue, unpaid and paused subscribers go to the portal. A `CANCELED` organisation can't check out, as before (CAL-125).
- **Tenant isolation:** customer ids come only from the caller's own rows; nothing is taken from the request. Another customer's pages and subscriptions aren't touched.
- **Recursion:** each level needs a different subscription to be over and another to be stored, so I found no endless loop. A write that lost a race is retried at most four times.
- **Suspension:** a suspended organisation stays suspended after the switch (*run*).
- **Deletion:** it cancels every open subscription of the stored customer, so one we switched to is included.
- **Callers:** the checkout, updated and deleted handlers, `/sync` and the failed-payment handler are right with the new `subscriptionId`. After a switch the number isn't released.
- **Stripe can't be asked:** the event answers 500 and nobody is cut off.
- **Logs and answers:** errors from the new Stripe calls go through `failedStripeRequest` or `stripeErrorForLog`. No Stripe text or customer data gets out.
- **Rate limit:** the 11th checkout in a minute answers 429 (*run*), per organisation, after the role check.

## What I ran
- The whole billing suite in a copy: 619 of 619 pass. `tsc` for billing-service is clean.
- 11 experiments and 19 undone fixes in that copy, which is removed.
- Not run: the real Stripe, and Postgres. `tests/integration/stripe-events.check.mjs` should still pass, by reading, but its fake Stripe doesn't list subscriptions, so the switch is untested on a real database.

## Summary
This closes the double payment for a normal customer, including one with two tabs. Before merging, limit the switch to subscriptions that carry the organisation's id, and use one customer for both steps of adding a top-up card. Before go-live, close the two remaining races: two admins starting at the same moment, and a page paid while a second one is being made. All four fixes are a few lines, so I would do them in this pull request. The tests also need work, because they don't notice when several of the fixes are undone.

## After the review (main session)

- **1** fixed: only a subscription that carries this organisation's id counts.
- **2** fixed: a top-up uses the customer its card is saved with; a checkout uses the subscription's.
- **3** fixed: no key; the first request to save its customer wins and both use it. The other one stays empty at Stripe.
- **4, 7** fixed: a page that can't be closed is looked up. If it was paid, or a subscription runs after our page was made,
  no page stays open and the customer goes to the portal.
- **5** fixed: the races are forced, and each row of the table has a case.
- **6, 8** fixed. **9** accepted: Callora isn't live.
- A test of the crash guard asked its child process for a status before it had started; it waits now.

## Re-review

Commit caef34d, `git diff be8a369..caef34d` · security-reviewer · 2026-12-26

**Verdict:** PASS

Findings 1 to 8 are fixed, and 9 is accepted. I found nothing new that has to be fixed before merging or go-live.

- **Checkout (3, 4, 7), by reading and with the forced races in the tests:** the request that makes its page last lists the pages
  after that, closes all but one, and only then looks for a subscription. So no order of paying, closing and creating leaves a
  payable page beside a running subscription. This relies on Stripe listing a paid subscription at once. The exception is Stripe
  failing while the last page is closed: the answer is 500, and the next checkout closes that page.
- **Refused for good:** no. If three requests cross, one can answer 500 ("closed by another request"), and trying again works.
  A customer with a running subscription always gets the portal, also for one an operator made by hand in Stripe.
- **Customers (2, 3):** the first save wins and both requests read it back. With two customers, checkout uses the
  subscription's and the card setup uses the saved card's, as the later top-up steps do.
- **Switch (1, 6, 8):** only subscriptions with this organisation's id count, paid ones first. The caller's own rows still decide the customer.
- **Undone fixes (*run*):** all ten from finding 5 are now noticed. Of 19 changes in total, 17 are noticed.
  - One of the other two changes nothing: ignoring "paid" while closing is covered by the subscription check after it.
  - *Later, low:* if the **last** save of a customer wins instead of the first (`routes/billing.ts`, `stripeCustomerId: null` in
    `updateMany`), no test fails. Let the second request save after the first has read its customer back.

Run: the billing suite, 631 of 631, and `tsc`, in a copy that is removed. Not run: real Stripe, Postgres.
