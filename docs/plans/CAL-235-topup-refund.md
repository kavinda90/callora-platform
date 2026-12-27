# CAL-235: a refunded top-up takes its credit off

Approved in D-023 (2). Until now a refund made in Stripe left the credit on the balance.

- `charge.refunded` → `applyRefund` in `services/billing-service/src/lib/credits.ts`. In one transaction, under the ledger's lock: Stripe's total refunded so far, at most what was credited, minus what `REFUND` rows for this payment already took. The rest comes off, with a `REFUND` row and an audit row. Repeated, late and simultaneous events take nothing twice.
- The refund arrives before the credit: the payment is read from Stripe and credited first. That payment also decides whether it is a top-up at all.
- The balance may go below zero. `lifetimeAddedCents` stays, so onboarding doesn't charge a first top-up again.
- A top-up that can't be credited (made before attempts were saved, or paid with another amount) gets only an audit row, as before.
- A dispute or a refund that fails later changes no balance: one audit row, an operator decides. There is no tool yet to give credit back.
- The top-up report shows `CREDIT NOT TAKEN OFF` and `TOO MUCH TAKEN OFF` when Stripe and the balance disagree.

- A balance below zero shows as low, not as active.

No migration, no new screen. Stripe must send `charge.refunded` (already in the onboarding checklist). Deploy: `io`, `edge` and the frontend, in any order.

Tests: `topup.test.ts`, and three cases in `tests/integration/topups.check.mjs` on PostgreSQL. Not run: real Stripe. In test mode, refund a top-up in two parts and look at the balance after each.
