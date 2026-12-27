# CAL-207: who has another plan than they pay for

## Acceptance criteria
1. Once a day every live Stripe subscription is compared with the plan stored for its customer.
2. A difference is an audit row of the customer, `billing.plan_mismatch`, written again only when it becomes another one, or after 30 days. The log holds the totals. No row says that a difference ended.
3. Six kinds: another plan; a price of no plan; a paid subscription we haven't stored; one we count as running that Stripe doesn't; one who pays while we count them as cancelled; a deleted customer who still pays.
4. Nothing else is changed. An operator may have given a plan on purpose.

## Choices
- Subscriptions bought or renewed within the last hour are left out: the event may still be on its way. A plan changed within the hour isn't, since its period needn't start anew.
- The job fails when Stripe lists no live subscription while we have several: that is another account's key.
- A plan given without any subscription isn't reported: there is no price to compare.

## Not in this item
- A page of its own. The admin audit log lists all differences with the filter `plan_mismatch`.
