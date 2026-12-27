# CAL-207: who has another plan than they pay for

## Acceptance criteria
1. Once a day every live Stripe subscription is compared with the plan stored for its customer.
2. A difference is an audit row of the customer, `billing.plan_mismatch`, written once for as long as it stays the same. The log holds the totals.
3. Four kinds: another plan; a price of no plan; a paid subscription we haven't stored; one we count as running that Stripe doesn't.
4. Nothing else is changed. An operator may have given a plan on purpose.

## Choices
- Subscriptions bought or renewed within the last hour are left out: the event may still be on its way.
- A plan given without any subscription isn't reported: there is no price to compare.

## Not in this item
- A page that lists the differences of all customers. Today they are on each customer's page in the admin area.
