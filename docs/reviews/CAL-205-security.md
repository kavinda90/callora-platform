# CAL-205 security review: customers change plan

Branch `cal-205-change-plan`, commit 4b64461 against d1f6a7d. Reviewer: security-reviewer, 2026-12-26.
Plan: `docs/plans/CAL-205-change-plan.md`, approval D-019.

**Verdict:** PASS WITH NOTES. Fix finding 1 before merging; findings 2 to 6 before go-live.

*Run* means I ran it, against the tests' fake Stripe and fake database. Everything else is by reading. Nothing was tried
against Stripe. *Memory* marks what I believe about Stripe without having read it for this review.

## Before merging

### 1. Medium: two plan changes at once are both carried out
`services/billing-service/src/services/planChange.ts:158-175`. The checks (current plan, amount, no change scheduled) and the
request to Stripe aren't one step, and nothing holds a second request back. The idempotency key (line 191) contains the
target, so it only stops the same offer twice.

*Failure, run:* on Starter, Pro and Enterprise confirmed in two tabs at the same moment. Both answer 200, both updates reach
Stripe, two invoices are paid, and the organisation ends on Pro. In real Stripe the second update would start from
Enterprise, so its amount isn't the one shown; the difference probably becomes customer credit (*memory*). Criterion 2 is broken.

*Failure, run:* an upgrade to Enterprise is paid while a lower plan is being scheduled. The schedule is then written with
items read before the upgrade (line 248): its **current** phase says Pro. Stripe would put the customer who just
paid for Enterprise back on Pro (*memory*).

*Fix:* one change at a time per organisation for `changePlan` and `keepPlan`, across processes, and answer 409 to the second.
Load the subscription after taking the lock. The code already uses `pg_advisory_xact_lock` (`callTools.ts:290`); as Stripe is called
while it is held, use the `try` form and a transaction timeout longer than the Stripe timeouts. Add a test with two targets.

## Before go-live

### 2. Medium: an unpaid upgrade that wasn't withdrawn stays chargeable, and nothing cleans it up
`planChange.ts:194-220`, `load` at 42-65, webhook at `routes/billing.ts:669`. If the process stops between the update and the
void, the void fails, or the update's answer is lost, the invoice stays open for up to 23 hours (the plan's own reading).
`load` never looks at `sub.pending_update`, and no event handler does.

*Failure, run:* declined card, void fails, customer tries again with a good card: 200, the second invoice is paid, the first is
still open. If the first is paid later, the customer pays twice. A lower plan is also accepted while the upgrade is
pending. With the answer to the update lost: 502, invoice open, no void tried. Whether Stripe itself voids the first invoice
when a second update arrives, I don't know. Criterion 3 says nothing is charged later.

*Fix:* in `changePlan`, if `sub.pending_update` is set, void `latest_invoice` first and refuse if that fails. Do the same in the
`customer.subscription.updated` handler for a pending update older than a few minutes, or in a small periodic job. Give the
update an explicit timeout: the SDK's default is 80 seconds with retries, while the page gives up after 60.

### 3. Medium: a declined upgrade wipes the usage so far
Accepted in the plan ("Stripe discards the usage on the voided invoice"), which calls it something to look at with CAL-110.
But the CAL-110 row in `docs/backlog.md:99` doesn't mention it, and it can be done on purpose.

*Failure:* near the end of each period a customer sets a card that declines, presses Upgrade, and then restores the good card.
The plan stays, the account isn't overdue (that is the new exemption), and the month's metered usage is never paid.

*Fix:* give it its own backlog item, marked before go-live. Either charge only the plan difference, or report the voided
usage again. Until then, don't set the `STRIPE_METER_*` prices with this feature on.

### 4. Medium: the lower plan's schedule doesn't keep the subscription's card
`planChange.ts:228-238` sends discounts and tax again because "Stripe drops whatever isn't sent again", but not
`default_payment_method`, `collection_method`, `billing_thresholds` or `invoice_settings`. *Run:* the phases sent hold only
discounts, tax rates, automatic tax, items and dates.

*Failure (memory):* Checkout saves the card on the subscription, not on the customer. If the phase's card is dropped, the next
invoice finds no card, and a customer who only chose a lower plan becomes overdue.

*Fix:* send `default_payment_method` again when the phase has one, and add to the test-mode list: after scheduling and after the
switch, the subscription still has its card and the invoice is paid. Use a customer who paid through Checkout.

### 5. Low: failed and unclear requests leave no audit row
`routes/billing.ts:212-220`. The row is written only after success, though criterion 5 says each request is.
*Run:* after an update whose answer was lost there is no row, although an invoice exists.

*Fix:* write the request before calling Stripe, and the outcome afterwards.

### 6. Low: an operator signed in as the customer can charge the customer's card
`routes/billing.ts:184`. A platform operator's impersonation token carries the admin's role and `impersonatedBy`, which these
routes don't check. The audit row then names the customer's admin as the one who confirmed. `crm-service/src/routes/privacy.ts:183`
already refuses such tokens for deletion.

*Fix:* refuse them on `/plan/change` and `/plan/keep`, or record `impersonatedBy` in the audit row. This is the owner's choice.

## Later

7. Low: `planChange.ts:170` releases any schedule without a next phase, including one set up in Stripe's dashboard to **end** the
   subscription (`end_behavior: cancel`). *Run:* it is released and the subscription would go on. Refuse unless it is `release`.
8. Low: `plan-controls.tsx:66-68` promises "you'll pay {list price}" from the next period, without tax or discounts.
   Say "plus tax, less any discount" or show Stripe's own figure. `money()` is also wrong for currencies without cents.
9. Low: no test notices when the error of the sync after a paid upgrade is thrown instead of logged (line 203).

## Answers

1. **Money.** One offer confirmed twice charges once. The amount is recalculated with the same date and must be equal. An offer
   is valid for 15 minutes. The higher plan is stored only when Stripe has moved the item, so there are no limits without payment.
   After a decline a new look gives a new date and so a new key. Exceptions: 1 to 3.
2. **Webhook.** The exemption needs `billing_reason` `subscription_update` *and* a subscription that is active now. One that is really
   overdue is `past_due` and is still marked. *Run:* the event for a left-over upgrade blocks nobody.
3. **Lower plan.** Nothing is charged now; half-finished set-up is released, and if that release fails, the empty schedule is released by the next
   change. When the lower price starts, the event stores the plan (CAL-204). A metered item missing from the schedule would be added
   again by that event. Cancelling and deleting while one is scheduled is undocumented by Stripe and rightly on the test-mode list.
4. **Who.** The subscription id comes only from the organisation's own row. *Run:* overdue, suspended, cancelled and deleted
   organisations get 402 on all four routes; the sixth change in a minute gets 429. The limits are per process. Members are
   refused (test). Answers have fixed texts, logs use `stripeErrorForLog`, and audit rows hold only the plan, kind, date and amount.
5. **Text.** It says honestly that the charge is now, how much, that usage is included, and when the lower limits start. See 8.
6. **Tests.** 23 of 24 undone parts are noticed. They don't cover two different changes at once (1) or a second try after a
   failed void (2).

No off-limits file, migration, setting or dependency is changed.

## What I ran

In a copy, removed afterwards: billing-service tests 682 of 682, its typecheck clean, 10 probes, 24 undone parts. Frontend typecheck
clean and ESLint clean for the two new files, with the packages of another worktree. Not run: other services' tests, a browser, Stripe.

## Summary

The design is sound: the customer sees Stripe's own figure, exactly that figure is charged or nothing, and the higher plan
counts only once it is paid. Two gaps remain around that. Two different changes confirmed at the same moment are both carried out, so
more can be charged than was shown; a lock per organisation fixes it and should come before merging. And an unpaid upgrade
that couldn't be taken back stays open for up to 23 hours with nothing to clean it up. Before real customers pay, also close the way to
wipe metered usage with a declining card, and check in Stripe's test mode that a scheduled lower plan keeps the customer's card.

## After the review (main session)
- 1: fixed. One change at a time per organisation (advisory lock, 409 for the second), and the subscription is read after the
  lock is taken. Tested in memory and against a real Postgres.
- 2: fixed. An unpaid upgrade is withdrawn by `customer.subscription.updated` and `invoice.payment_failed`, and before the next
  change; if that fails nothing more is charged. Every request to Stripe has a time limit.
- 3: filed as CAL-209, before any metered price is set.
- 4: fixed, and on the test-mode list.
- 5: fixed. The request is written first, a failure in a second row.
- 6: refused, as for deletion.
- 7, 8, 9: fixed.
