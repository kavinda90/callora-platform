# CAL-205 — Customers change plan in Callora

Approved by Kavinda (D-019): an upgrade charges the customer the price difference.

## Criteria
1. An admin of a paying organisation sees their plan and the others on the billing page. Members, and organisations that
   are overdue, suspended or cancelled, can't change it.
2. Before an upgrade the page shows the amount. Exactly that amount is charged, or nothing.
3. The higher plan and its limits count only once the payment succeeded. If it fails, the plan stays, the customer isn't
   overdue, and nothing is charged later.
4. A lower plan starts with the next period, charges nothing now, and can be undone until then.
5. The billing date stays. Each request is written to the audit log.

## Technical plan
- billing-service `services/planChange.ts`, routes `GET /plan`, `POST /plan/preview`, `/plan/change`, `/plan/keep`.
- Upgrade: Stripe's invoice preview with a fixed `proration_date`; the same date in the update, with `always_invoice` and
  `pending_if_incomplete`. An unpaid one is voided at once, because Stripe would keep it open for 23 hours.
- Lower plan: a subscription schedule with two phases, released afterwards.
- One change at a time per organisation: a Postgres advisory lock (`lib/planLock.ts`), checked against a real database.
- An unpaid upgrade whose request died is withdrawn by Stripe's events and before the next change.
- `invoice.payment_failed` for an upgrade no longer makes a customer overdue while the subscription is active.
- Frontend: `actions/plan.ts`, `components/plan-controls.tsx`, on `/billing`.
- No migration, no setting, no dependency. Built on CAL-204.

## Accepted
- A card that needs the bank's confirmation (3-D Secure) can't upgrade here; the text says to try another card.
- With metered prices an upgrade also bills the usage so far, and the text says so. If that payment fails, Stripe discards
  the usage on the voided invoice: CAL-209, before any `STRIPE_METER_*` price is set.
- From memory of the interface, not from the documentation: metered items have no quantity in a phase. Checked in test
  mode before go-live, see `docs/ops/DEPLOY_PROD.md`.

## Log
- 2026-12-26 main session: built, after reading Stripe's pages on pending updates, prorations and schedules.
- 2026-12-26 after the review: findings 1, 2, 4 to 9 fixed, 3 filed as CAL-209. An operator signed in as the customer can't
  change the plan, as for deletion.
