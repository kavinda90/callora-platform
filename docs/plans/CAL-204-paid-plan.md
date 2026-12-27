# CAL-204 — A customer gets the plan they pay for

## Criteria
1. When a customer pays for a plan at checkout, or changes it in Stripe's portal, the plan we store changes, and the limits with it.
2. The plan comes from the price of the subscription as Stripe has it now, never from the event or the browser.
3. A plan that an operator gave by hand stays through monthly renewals and other events. It changes only with a new purchase or price change.
4. A subscription not yet paid for, or over, changes no plan. A price that belongs to no plan changes nothing and is logged as an error.
5. Each change writes one audit row, `billing.plan.change`.

## Technical plan
- billing-service: `lib/subscriptionSync.ts` stores the plan in the same transaction as the status; `routes/billing.ts` passes on whether the event names a changed price or a first payment.
- No migration, no setting, no dependency. Built on CAL-108.

## Accepted
- A lower plan counts at once when Stripe says so. Set the portal to change down at the end of the period if customers should keep what they paid for.
- Subscriptions bought before this keep the stored plan until their next purchase or price change. Callora isn't live, so there should be none.

## Log
- 2026-12-26 main session: built.
- 2026-12-26 after the review: "bought" means that the plan's price isn't among those the event says were there before, so
  an added meter or a renewal leaves an operator's plan alone. The second look also compares the prices.
