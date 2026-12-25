# CAL-026 — security review

Branch `cal-091-topup-once` vs `cal-070-part-2` (cb7f1ca..090149c; code 9df3729, tests d2ba741 and 090149c). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-091-topup-once.md`, task 1. `cal-070-part-2` was merged in again during the review (d9971eb); in billing's code that changed only `services/stripe.ts` (CAL-092), which I read too.

**Verdict:** PASS WITH NOTES. Signature checks, claims and tenant separation hold. Finding 1 leaves a paid subscription running for a deleted organisation in a rare race.
The fix is a few lines, and I recommend making it in this branch. Finding 4 is older, but costs money and should be fixed before go-live.

## Added or widened by this change
**1. Medium: deleting an organisation during a checkout can leave its new subscription running.** `services/billing-service/src/routes/billing.ts:402` and `:466`, `services/billing-service/src/lib/subscriptionSync.ts:126`.
The handler checks `isOrgClosed`, then waits for Stripe (up to two tries of 10 seconds each), then saves the subscription. It doesn't check again. If the deletion runs during that wait, it finds no subscription to cancel and reports success.
The handler then saves the new one.
- Run with the real handler and the real cancel route, with checkout, `created` and `updated` all waiting on Stripe: deletion answered 200, all three events answered 200, and nothing was cancelled. The subscription stayed active in
  Stripe, our row said ACTIVE, and there was no `GDPR_LATE_SUBSCRIPTION_CANCELLED` record. Sending the checkout event again did nothing, because it counts as processed.
- It is the same when a cancelled customer buys a new subscription. The organisation itself was not reactivated, and calling-service refuses to buy a number for it (read).
- It is cancelled only when Stripe sends a new subscription event, which may be the next renewal. In the control runs, with the deletion before or after the event, it was cancelled at once.
- The old code had the same gap, but only between two database queries (read).

Fix: after `syncSubscription` returns, and before looking at `kept`, check `isOrgClosed` again and call `cancelLateSubscription` if it is closed. The deletion marks the organisation before it reads the
subscription, so one of the two then always sees the other. Extend the test at `stripeEvents.test.ts:237`: it checks only the organisation, not that the subscription is cancelled.

**2. Low: a payment-failed email can go to someone whose organisation was just deleted.** `services/billing-service/src/routes/billing.ts:585`.
The address is read first, then Stripe is asked twice, then the email is sent. Run: with the deletion during the first Stripe request, the email went to the old, erased address. notification-service can't stop it, because it isn't told the organisation.
Fix: check `isOrgClosed` again just before sending.

**3. Low: failed events can't be traced in the logs.** `services/billing-service/src/routes/billing.ts:366`, with the errors at `lib/subscriptionSync.ts:60` and `:75` (read).
`stripeErrorForLog` rightly drops the message, so "did not settle" and "no subscription row" are both logged as just `name: "Error"`. The claim is deleted on failure too, so nothing on our side says which event failed.
Fix: also log `event.id` and `event.type`. Neither is personal data or a secret.

## Older problems
**4. Medium: one checkout can buy up to three phone numbers. Not in the backlog; add it, before go-live.** `services/calling-service/src/services/numberProvisioner.ts:124`.
Checkout, `created` and `updated` are different events, so the claim doesn't join them, and each asks for a number. `provisionDedicated` checks for a number, buys one and only then saves it, without a lock.
Run: three requests at once bought three numbers. Only the last one saved is kept; we would pay for the others with no record of them. CAL-026 makes no more requests than before.
Fix: claim the organisation's `OrgVapiNumber` row before buying.

**5. Low: resending an event no longer retries a failed number purchase.** `services/billing-service/src/routes/billing.ts:426`.
The request to calling-service isn't waited for. Run with calling-service down: the event answered 200, and resending it later sent nothing. Before this change, a resend from the Stripe Dashboard repeated the request. A later "active" event still
does. This follows from acceptance criterion 11, so accept it, but tell operators to use calling-service's own provisioning route. Fix with finding 4.

## Known items
CAL-108, CAL-111, the duplicate audit row, 500 for a subscription that Stripe doesn't have, and CAL-071 are as stated. None is worse, except that findings 1 and 4 also concern events that arrive together.

## What holds
- **Signature (read, tests run).** `verifyWebhook` runs on the raw body before any database access. The route comes before the JSON parser in billing and in the `io` bundle, neither of which changed. A bad signature gets 400 and writes no event row.
- **Claims (read, tests run).** The primary key allows one owner, and takeover is one conditional update. Completing and releasing match our own `receivedAt`, so an old owner can't finish or remove a newer claim. A delivery that isn't
  the owner gets 409, never 200, until the work is done, so a crash doesn't lose the event.
- **Repeats (read).** Status writes, metered items and the late cancel can be repeated. No credit is added here. Only the payment-failed email can go out twice, if saving the finished claim fails; the plan accepts this.
- **Order (read, tests run).** What is stored comes from Stripe, not the event. The write applies only if the stored subscription is still the one that was read, and a second read catches a slow handler.
- **Tenant separation (read).** For checkout and subscription events the organisation comes from metadata that our server sets from the login, on a signed event; for invoices, from our stored customer id. So it isn't always looked
  up from stored ids, but no customer can set it: our code never copies it from a request. Every write is limited to that organisation. `stripeCustomerId` and `stripeSubscriptionId` are unique, so one
  organisation can't take over another's: the save fails with 500.
- **Secrets (read).** The new Stripe reads don't log. Their errors reach only the webhook handler, which logs type, code, status and request id. Answers are fixed text.
- **New emails, purchases or charges: none (read).** Numbers and emails are requested in the same cases as before or fewer.
- **Network guard (read, tests run).** Only vitest configs and test scripts load it. No service, bundle or shared source refers to it.
- **Scope.** No migration, dependency or CLAUDE.md §7 file.

## What I ran
Billing tests (314) and the two root tests for the guard and kept keys (80) pass on d9971eb. My own runs for findings 1, 2, 4 and 5 used the real handlers with a fake database and a fake Stripe, from a scratch folder, now deleted.

## Not verified
- Real Stripe, its real delivery timing, and how often finding 1 would happen.
- Postgres: I did not repeat qa's `stripe-events.check.mjs`. The locking and the unique columns are from reading.
- The old code was read, not run. The gateway, Docker, the bundles and the frontend were not run.
- The CI step for the Postgres check, which isn't there yet.

## Summary for the human
Each Stripe event is now processed once, in the right order, and no customer's event can change another customer's plan. I found no leaked keys and no new charges, emails or purchases. One rare case needs a small fix, best made before
merging: if a customer deletes their organisation in the seconds while a new subscription is being set up, that subscription can stay active in Stripe until its next event. Separately, an older problem in the phone number code can buy up to
three numbers for one checkout, and it needs its own backlog item before go-live.

## After the review (main session)

Findings 1, 2 and 3 are fixed in this branch: both handlers check `isOrgClosed` again after the sync and cancel the subscription, the payment-failed email is checked again just before sending, and a failed event is logged with its ID and type. The new tests fail on the reviewed code. Findings 4 and 5 are CAL-118.
