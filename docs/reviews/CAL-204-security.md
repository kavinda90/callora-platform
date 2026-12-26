# CAL-204 — security review

Branch `cal-204-paid-plan`, commit 0f8e8e2 vs `cal-108-one-subscription` (caef34d) · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-204-paid-plan.md`

**Verdict:** PASS WITH NOTES

A customer can't choose a plan or price through our API, and the plan always comes from Stripe's current subscription. But two changes in quick succession can leave the wrong plan stored, and an operator's plan can be overwritten when nothing was bought. Fix findings 1 and 2 before merging. No off-limits file, migration or dependency changed. *Run* means I ran it against the branch's fake Stripe; everything else is by reading.

## Before merging

### Medium
**1. Two quick plan changes can leave the higher plan stored.** `services/billing-service/src/lib/subscriptionSync.ts:107`.
The second look at Stripe compares the status and the period end, not the price. A plan change moves neither.
*Failure, run:* a customer on Pro changes to Enterprise and straight back. The first handler has read Enterprise and is slow; the second handles the change back in full. The first then saves Enterprise and finds nothing different. The customer pays for Pro and has Enterprise limits until the next price change; `/sync` and renewals don't correct it. The other way round, they pay for Enterprise and keep Pro.
Fix: also compare the price ids of `after` and `sub`. Add a test with this order.

**2. Any change of the items counts as a new purchase.** `services/billing-service/src/routes/billing.ts:587`.
`Boolean(before?.items)` is true whenever Stripe names the items, also when the plan's price is the same.
*Failure, run:* an operator gave Enterprise to a customer who pays for Starter. A metered price is added to the subscription, which `ensureMeteredItems` does by itself when a new meter is configured. The plan falls back to Starter. This misses criterion 3.
It may also happen at every renewal: from memory, newer Stripe API versions keep the billing period on each item, so a renewal names the items too. The webhook's version is set in Stripe's dashboard, not in our code. Not checked.
Fix: compare the plan's price in `before.items.data` with the one in the current subscription, and pass `true` only if they differ. Test an added meter and a renewal that names the items.

## Before go-live

### Medium
**3. Check that Stripe's portal can change our subscriptions at all.** `docs/ops/DEPLOY_PROD.md:140`.
Our checkout adds metered prices to the plan (`services/stripe.ts`, `_doCreateCheckout`). From memory, Stripe's portal only lets a customer cancel a subscription that has several products or usage-based prices. Not checked.
*Failure:* since CAL-108 a subscriber is always sent to the portal. If this limit applies, no subscriber can change plan.
Fix: try it in Stripe's test mode with the meters configured. If it fails, we need our own plan change.

**4. The portal instructions don't say when an upgrade is charged.** `docs/ops/DEPLOY_PROD.md:141`.
The higher limits count as soon as the price changes. If the portal adds the difference to the next invoice, a customer can use Enterprise limits for weeks before paying for them, and may cancel first.
Fix: add "charge the difference at once" to the instructions, and try a declined card in test mode.

### Low
**5. One change can write two audit rows.** `subscriptionSync.ts:101,164`.
*Run:* the checkout and the subscription event for one purchase, handled together, wrote `billing.plan.change` twice. Criterion 5 says one. An operator's change between the read and the write can be overwritten in the same way.
Fix: when the plan changes, add `planId: row.planId` to the `where` of the `updateMany`, so the slower one reads again.

**6. "New purchase" is forgotten between rounds.** `subscriptionSync.ts:99`.
*Run:* a new subscription is stored while incomplete and is paid before the second look. The next round no longer counts it as new, so the plan isn't stored. The checkout event corrected it in the same run, so it only matters if that event is lost.
Fix: keep it once true, with a variable outside the loop.

## Later

### Low
**7. A lost price event is never made up for.** `/sync` and later events leave the plan alone on purpose. Stripe retries for about three days, so this needs a long outage. Fix: a report of customers whose stored plan differs from their price.

**8. With two plan prices on one subscription, the database picks one.** `subscriptionSync.ts:59` has no order. Our checkout never makes such a subscription; an operator could in the dashboard. Fix: if more than one plan matches, log it and change nothing.

**9. Two parts can be undone without a test failing** (*run*): the audit row written outside the transaction, and the error log for an unknown price. Fix: a test where the audit row fails and the plan must stay, and one that expects the log.

## Checked, no finding
- **Not paid for:** an incomplete or ended subscription changes no plan. An upgrade that leaves the subscription overdue stores the new plan, but the organisation becomes `PAST_DUE` and is blocked (*run*).
- **Influence by the customer:** the browser sends only a tier. The price comes from our `Plan` table, and the metadata is set by our server.
- **Other prices:** metered prices and unknown prices give no plan. An old event sent again reads Stripe's current state.
- **Operator's plan:** a renewal that names no items leaves it alone. A new purchase replaces it, as planned.
- **Switch:** the other subscription's plan is stored (*run*). **Cancellation:** the plan stays, and the organisation is `CANCELED` and blocked (*run*). **Deletion:** a closed organisation's events don't reach this code.
- **Downgrade:** counts as soon as Stripe says so, as the plan accepts.
- **Tenant isolation:** the organisation id comes from the signed event or the session, and every write is limited to it. `Plan` is shared data.
- **Audit and logs:** the row is written in the same transaction as the plan. The log holds the organisation id and price ids, and no customer data.

## What I ran
- The billing suite in a copy: 643 of 643 pass, and `tsc` is clean.
- 9 experiments, and 14 parts undone: 12 are noticed. The copy is removed.
- Not run: real Stripe and Postgres.

## Summary
Paying for a plan now changes the limits, and I found no way to get a higher plan just by asking for it. Before merging, make the second look compare the price, so that quick changes can't leave the wrong plan, and count only a real change of the plan's price as a purchase, so that an operator's plan lasts. Before go-live, try a plan change in Stripe's test mode with metered prices, because the portal may not allow it, and set upgrades to be charged at once.

## After the review (main session)

- **1, 2, 5, 6, 8, 9** fixed, with a test each.
- **3** confirmed in Stripe's documentation (docs.stripe.com/customer-management, "Limitations"): a subscription with
  several products or usage-based billing can only be cancelled in the portal. Our own plan change is CAL-205; the deploy
  guide says when the portal works.
- **4** added to the deploy guide.
- **7** goes with CAL-205.

## Re-review

Commit 748880e, `git diff 0f8e8e2..748880e` · security-reviewer · 2026-12-26

**Verdict:** PASS

Findings 1, 2, 5, 6, 8 and 9 are fixed, and 3 and 4 are in the deploy guide. CAL-205 now blocks go-live if metered prices are used: until then no subscriber can change plan.

- **Order of events (*run*):** A→B→C handled in both orders ends on C. A→B→A ends on A, one after the other and with a slow first handler. A→B→C→A with a slow first handler ends on A.
- **`pricesBefore`:** an added meter or a renewal that names the items leaves an operator's plan alone. A real price change replaces it, also when the customer changes back, as criterion 3 says. A `previous_attributes` that is wrong can only decide whether we look; the plan itself always comes from Stripe's current price.
- **"Did not settle":** by reading, `save` is refused only if the stored plan or subscription changed since it was read, and each round reads again. It takes four such changes in a row; then the event answers 500 and Stripe sends it again.

*Later, low:* **a failed second look can leave the plan in between** (`services/billing-service/src/lib/subscriptionSync.ts`, `purchase`).
*Run:* the customer changes A→B→A. The slow first handler saves B, and its second look at Stripe fails. When Stripe sends the event again, the price is A, which was there before, so it no longer counts as a purchase. B stays stored while the customer pays for A, until the next price change. It needs a fast change back, a slow handler and a failed request together.
Fix: let CAL-205's report of stored plans that differ from the price find it.

Run: the billing suite, 651 of 651, `tsc`, and 7 experiments, in a copy that is removed. Not run: real Stripe, Postgres.
