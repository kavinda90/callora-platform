# CAL-108 — Nobody pays for two subscriptions

## Criteria
1. A customer with a subscription that is active, trialing, overdue, unpaid or paused gets Stripe's portal instead of a checkout. No second subscription starts.
2. A customer has one open checkout page at a time: a new one closes the others, also when two requests come at once.
3. If a page is paid at the moment we close it, no new page is made.
4. Checkout and top-up share one Stripe customer per organisation. Two first requests at once make one.
5. When the subscription we have stored ends and the customer has another live one, we switch to that one. They aren't cut off and keep their number.
6. If Stripe can't be asked, nobody is cut off and no page is given.
7. The same plan can be opened again after its page was closed or paid. Before, the old page came back for 24 hours.

## Technical plan
- billing-service only: `services/stripe.ts` (`createCheckoutSession`, `createCustomer`, `listOpenSubscriptions`), `lib/subscriptionSync.ts`, `routes/billing.ts`.
- `/checkout` still answers `{ url }`, so the frontend doesn't change. New limit: 10 checkouts a minute per organisation.
- No migration, no setting, no dependency. No new kind of charge.

## Accepted
- A customer who already has two live subscriptions keeps both; an operator is told, as before (`billing.two_live_subscriptions`).
- Organisations that already have two Stripe customers keep them. The checkout uses the subscription's.
- Changing the plan in the portal needs plan changes to be switched on in Stripe's dashboard.
- Paying for a plan still doesn't change the plan we store: CAL-204.

## Log
- 2026-12-26 main session: built.
