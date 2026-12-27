# CAL-091 and CAL-026 — A top-up is charged once and credited once; Stripe events are processed once

needs-approval: yes (K1 and K2 below) · type: bug, money · owner: backend-dev, frontend-dev, qa · services: billing-service, frontend · migration: none

## Spec

**Problem.** `POST /api/billing/credits/topup` (`services/billing-service/src/routes/billing.ts:259-327`) charges the card with no idempotency key and
adds the credit afterwards in a separate step. The webhook ignores `payment_intent.succeeded`, records no event ids and trusts the state inside each event.

**Run against today's code** (scratch Postgres, fake Stripe):

| Case | Charges | Credit |
|---|---|---|
| Saving the credit fails | 1 | none; the webhook then answers 200 and adds nothing |
| The customer tries again after that | 2 | one top-up |
| Stripe's answer never arrives, then a retry | 2 | one top-up |
| Two clicks at the same moment | 2 | two top-ups |

- The same event delivered twice is processed twice.
- A late `subscription.updated` (active) after `subscription.deleted` makes a cancelled customer active again.
- A redelivered `invoice.payment_failed` puts a customer who has since paid back to `PAST_DUE`, which blocks the API with 402.
- **Onboarding can charge $25 on every attempt.** The payment step charges and then calls `/api/me/provisioning/start`. That answers 400
  `BUSINESS_PROFILE_INCOMPLETE` for a new organisation (run), because the business profile is the next step (`frontend/src/app/onboarding/wizard.tsx:131-142`).
  The customer sees an error after paying, and a reload charges again (the reload is from reading).

**User story.** As a customer, when I add $25, I pay $25 once and get $25 of credit once, whatever happens to my browser, our servers or Stripe's messages.

### Where money and credit move today

| Place | Can charge twice? | Can credit wrongly? |
|---|---|---|
| Top-up from the billing page | **Yes** | **Never, or twice with the second charge.** Fixed here |
| Onboarding's first top-up (same route) | **Yes**, on each reload | Same. Fixed here |
| Automatic top-up | Doesn't exist. The screen has settings for it, but the route isn't there (F3) | – |
| Subscription checkout | **Yes**: nothing stops a subscribed customer from starting a second subscription (read; F2) | No credit involved |
| Dunning (`invoices.pay`) | No, Stripe pays an invoice once. Nothing creates `DunningState` rows, so it never runs (read; F5) | – |
| Metered usage, added to invoices | **Yes**: if Redis fails after Stripe accepts the report, the next hour reports it again (read; F4) | – |
| Platform refunds or credit | No such code | A refund made in Stripe leaves the credit in place. See K1 |

Only the top-up route changes a balance. No code spends credit.

### Acceptance criteria

*Charging*
1. The browser sends one key (a UUID) per top-up attempt. It keeps the key through double clicks, retries, reloads, timeouts and other tabs of the same
   browser until the outcome is known. A request without a valid key gets 400 and charges nothing.
2. However often and at whatever moment one key is sent, the card is charged at most once. This also holds after Stripe has forgotten the key.
3. The same key with another amount gets 409 and charges nothing.
4. An organisation has at most one unfinished attempt. A new key meanwhile gets 409 with the unfinished key, and the browser continues with that one.
   This covers cleared storage and a second device.
5. After a definite decline, nothing was charged. The customer sees Stripe's card text, and the next try uses a new key.
6. An unknown outcome is shown as "We couldn't confirm this payment yet. Press the button again to check. You won't be charged twice."
7. Onboarding charges only if the organisation has never had credit added, whatever key is sent.

*Credit*
8. A paid top-up adds its amount exactly once, whether the response or the webhook comes first, both come together, or only one comes. Balance, transaction row and audit row are saved together or not at all.
9. A payment that succeeds late, after we recorded a decline or gave up, is credited once.
10. Refunds, if K1 is accepted: a refund made in Stripe takes the refunded part off once. Partial, repeated and out-of-order refund events give the right total. A dispute or failed refund changes no balance and leaves an audit row.

*Webhooks (CAL-026)*
11. An event that was processed is answered 200 and does nothing again.
12. An event that failed is answered 500, and its next delivery is processed in full. Late cancellation for a deleted organisation (CAL-070) works as before.
13. Of simultaneous deliveries of one event, one is processed. The others get 409, so Stripe tries again. If the process dies halfway, a delivery after 10 minutes takes over.
14. The order of events doesn't matter: subscription and organisation status end up as Stripe's current state. An event about an older subscription doesn't change a customer who has a newer live one.

*Operators and limits*
15. A read-only report lists paid top-ups without credit, double charges and unfinished attempts. It changes nothing in Stripe or our database.
16. Unchanged: signature check before anything else, raw body before JSON parsing, amounts, who may top up, the 402 for blocked organisations, and what is logged (`stripeErrorForLog`).
   No customer is charged when they were not charged before, or charged more.

**Out of scope:** automatic top-up, spending credit, crediting or refunding old payments, card authentication in the browser (K2), and F1 to F7.

### Compliance and security
- CLAUDE.md rule 6 is the point of CAL-026. Rule 1: the organisation comes from the login, and is part of every row id. For webhooks it comes from metadata we set ourselves, on a signed event.
- The key is not a secret. Another organisation that sends it gets its own, separate attempt.
- The report prints Stripe ids, organisation ids, amounts and dates. No names, emails, card data or keys.

## Technical plan

### Approach
`CreditTransaction` is unused, and its id is a text primary key we can choose. One row per attempt is saved **before** charging, with id `topup:<orgId>:<key>`.
The same row remembers what was asked, and its change to `TOPUP` is the one moment when credit is added. That gives "once" without a new constraint.
The webhook adds credit through the same function as the route.
`StripeWebhookEvent` becomes the claim on an event. Subscription handlers stop trusting the event's content and read the current state from Stripe, which its
documentation recommends. The nearest pattern in our code is `cancelLateSubscription`, which also saves a row for work that may be repeated.

### 1. Top-up (`services/billing-service/src/services/topup.ts`, new)

Row states in `kind`: `TOPUP_PENDING` → `TOPUP`, `TOPUP_DECLINED` or `TOPUP_EXPIRED`. `amountCents` is 0 until paid, so sums stay right.
`metadata` holds the requested amount, customer, payment method and user, because a retry must send Stripe exactly the same parameters even if the card on file has changed.

**Start**, one short transaction with no Stripe call:
1. Create the ledger if missing and lock it (`SELECT … FOR UPDATE`, tagged `$queryRaw`).
2. Row exists for this key: another amount → 409 `topup_amount_mismatch`; otherwise continue with its state.
3. Another row is pending → 409 `topup_unfinished` with its key.
4. `firstTopUp: true` and `lifetimeAddedCents > 0` → "succeeded, already applied", no charge.
5. Otherwise save the pending row.

**Charge**, outside the transaction:
1. If the row already existed, first list the customer's payment intents since the attempt and look for `metadata.topupId`. Use **list, not search**: Stripe says search can lag. If found, settle it.
2. Not found and the attempt is over 23 hours old → `TOPUP_EXPIRED`. Never send an old key again: Stripe may drop keys after 24 hours and would then charge.
3. Otherwise create the payment as today, plus `metadata.topupId` and `idempotencyKey` = the row id. Never let the browser choose the whole Stripe key.

**Settle:**

| Stripe says | We do | Answer |
|---|---|---|
| `succeeded` | Add credit (section 2) | 200 `succeeded`; `alreadyApplied: true` if it was credited earlier |
| Card error, `requires_payment_method`, `canceled` | `TOPUP_DECLINED`, only if still pending | 422, card text and code |
| `requires_action`, `requires_confirmation` | Cancel the payment so that it can't succeed later, then as declined | 422 |
| Invalid request on the first try (e.g. card was removed) | Declined: nothing was charged | 422, generic text |
| `processing`, 409, 5xx, rate limit, wrong API key, timeout, idempotency error | Leave pending | 202 `pending`, text of criterion 6 |

Only a **first** invalid-request answer counts as "not charged". On a retry it proves nothing, so the row stays pending.

### 2. Credit (`services/billing-service/src/lib/credits.ts`, new)
`grantTopup(paymentIntent)` runs one transaction: lock the ledger; `updateMany` the row by id **and** organisation where `kind` is not `TOPUP`; stop if no row changed; add
`amount_received` to `balanceCents` and `lifetimeAddedCents`; write the `credits.topup` audit row with `paymentIntentId`, as today. It accepts declined and expired rows, for late success.
It refuses a currency other than USD or an amount that differs from the one requested: error log, no credit, and the report shows it.

A payment without `topupId` was made by the old code, which may already have credited it. The webhook only logs it; the report covers it.
A payment for an organisation marked for deletion is credited normally with one more audit row, so an operator can decide (D-011).

`applyRefund(charge)` (K1) uses the same lock. It subtracts Stripe's cumulative `amount_refunded` minus what `REFUND` rows with the same `ref` already took. A smaller or equal total does nothing.
If the refund arrives before the credit, it fetches the payment and grants first. Stripe copies the payment's metadata to the charge, so `topupId` is there. The balance may go below zero.

### 3. Events (`services/billing-service/src/lib/webhookEvents.ts`, new)
After `verifyWebhook`, never before:
1. Insert the event id (`createMany`, `skipDuplicates`). Inserted → ours.
2. Otherwise take it over with one conditional update: `processedAt` null and `receivedAt` older than 10 minutes → set `receivedAt` to now. One row changed → ours.
3. Otherwise 200 if `processedAt` is set, 409 if not.
4. Success: set `processedAt`, matching our own `receivedAt`. Failure: delete our row and answer 500, so the next delivery starts at once. If that delete fails, the 10-minute rule applies.

If the final save fails after the work is done, we answer 500 and the event is processed again. That is safe because each effect below can be repeated. The exception is
the payment-failed email, which could then go out twice. No long transaction is held during Stripe calls.

**Why this keeps CAL-070 working:** `cancelLateSubscription` still throws, the claim is deleted, and Stripe's next delivery runs in full. Update its comment "Nothing records the event id".

### 4. Handlers (`billing.ts`)
The check for a closed organisation stays first in each one.

- **`checkout.session.completed`, `customer.subscription.*`** → `syncSubscription(orgId, subscriptionId)`: retrieve the subscription, write its status and period to both tables in one
  transaction, **then retrieve again and repeat if it changed** (at most 4 rounds, then 500). The second read fixes a slow handler that overwrites newer state; run both ways, below.
  - Our stored subscription is a different one: a dead one in the event changes nothing. If only the event's is live, switch to it. If both are live, the later `created` wins, as in
    practice today, and an audit row `billing.two_live_subscriptions` tells an operator that the customer pays twice.
  - Number provisioning, release and `ensureMeteredItems` run only when the event's subscription is the one we keep.
- **`invoice.payment_failed`**: retrieve the invoice. Paid or void → nothing. Otherwise as today; after writing, look once more and call `syncSubscription` if it has been paid.
- **`payment_intent.succeeded`** → `grantTopup`. **`payment_intent.payment_failed`** → declined, only if still pending. Both ignore payments that aren't top-ups.
- **`charge.refunded`** → `applyRefund` (K1). **`charge.dispute.created`, `refund.failed`** → one audit row each for our top-ups, found through the payment intent id in `ref`.
- Stripe calls made here use a 10-second timeout and one retry.

Retrieving also fixes the format: events arrive in the Stripe account's API version, while our client is pinned to 2024-06-20.

### 5. Browser
- `frontend/src/lib/topupKey.ts` (new): get or create the key in `localStorage`, clear it, replace it. Falls back to memory if storage is blocked; criterion 4 then protects the customer.
- One Server Action, `addCredits({ key, firstTopUp })`, returns a result object and never throws. Onboarding uses it instead of `chargeFirstTopUp`, because Next.js hides the text of thrown errors in production (from memory).
- **Clear** the key on `succeeded`, `declined`, `expired` and `topup_amount_mismatch`. **Keep** it on `pending` and on any network error. On `topup_unfinished`, store the returned key and send once more with it.
- `alreadyApplied` on the billing page shows "Your earlier $25 payment went through and is in your balance. Nothing was charged now."
- `PaymentStep`: once the card is saved, another press doesn't confirm it again. Remove "credit your account immediately".

### 6. Report (`services/billing-service/src/scripts/topupReport.ts`, new)
Run by an operator with `node` inside the `io` container. It uses only Stripe list requests and database reads.
1. List succeeded payments with metadata `kind=credits-topup`. New ones need a `TOPUP` row with that `ref`. Old ones need a `credits.topup` audit row with that payment id.
2. The old audit write could fail on its own, so also compare each organisation's paid total with `lifetimeAddedCents`. Mark a payment `NOT CREDITED` only when the totals differ too, otherwise `CHECK`.
3. Mark refunded and disputed payments, and `POSSIBLE DOUBLE CHARGE` for two old payments by one organisation within an hour.
4. List attempts pending for over 24 hours.

### Changes by owner

| # | Owner | Task | May touch |
|---|---|---|---|
| 1 | backend-dev | CAL-026: sections 3 and 4, without top-up and refund events | `services/billing-service/src/{lib,routes,services}/**` |
| 2 | qa | Tests for 1; existing fakes need the event table, `invoices` and `subscriptions` reads | `services/billing-service/src/__tests__/**`, `tests/**` |
| 3 | backend-dev | CAL-091: sections 1, 2 and 6, and the remaining events | `services/billing-service/src/**` |
| 4 | frontend-dev | Section 5 | `frontend/src/lib/topupKey.ts`, `app/actions/{billing,onboarding}.ts`, `components/payg-billing-controls.tsx`, `app/onboarding/_steps/PaymentStep.tsx` |
| 5 | qa | Tests for 3 and 4 | as 2 |
| 6 | devops | Run the real-Postgres check in CI, next to `key-access-log.check.mjs`; correct the Stripe event list; describe the report | `.github/workflows/ci.yml`, `docs/ops/**` |

Two PRs: tasks 1 and 2, then 3 to 6. No change to `shared/src/**`, dependencies, environment variables or the bundles.

### Schema
**No migration.** `CreditTransaction.id` and `StripeWebhookEvent.id` are primary keys, which is all the uniqueness needed. A `@unique` on `CreditTransaction.ref` would be wrong,
because a payment and its refunds share it. The schema comment calls `CreditTransaction` immutable history: a paid row never changes again, but a pending one does.

### Cross-cutting checks

| Check | Applies |
|---|---|
| Tenant scoping | Every credit query filters on `organizationId`; row ids contain it |
| `getSecret()` | Unchanged; the report uses `getServiceSecret` too |
| Quota and spend cap | Not applicable: no vendor cost. Amount limits unchanged |
| DNC and consent | Not applicable |
| Webhook signatures | Still first; no database access before them |
| Audit log | Credit, refund, dispute, failed refund, two live subscriptions |

### What Stripe documents (read 2026-12-25)
- [Idempotent requests](https://docs.stripe.com/api/idempotent_requests): API v1 keys can be removed once they are at least 24 hours old, and a reused key then counts as a new request. The first result is replayed, including declines and 500s.
  Different parameters give an error. Results of failed validation or a clash with a running request aren't saved.
- [Low-level errors](https://docs.stripe.com/error-low-level): treat a 500 as unknown, and don't use a new key until it is resolved.
- [Webhooks](https://docs.stripe.com/webhooks): retries for up to three days in live mode, three times within hours in a sandbox. Manual resend for 15 days in the Dashboard, 30 with the CLI. No order is guaranteed, and `created` must not be used for ordering.
- [Search](https://docs.stripe.com/search): not for reading what was just written; list requests don't have that delay. [Metadata](https://docs.stripe.com/metadata): copied from payment intent to charge.
- **From memory:** an off-session payment that needs authentication fails as a card error and can't succeed later without another confirmation; a cancelled subscription can still be retrieved.

### Tests required
Tests marked **PG** need real Postgres, because the in-memory database can't show locking.

*Top-up*
1. **PG** Eight simultaneous requests with one key, and eight with different keys: one charge, one credit.
2. The answer is lost on every library retry, then the same key: one charge, credited. Control: the old code charges twice.
3. The credit transaction fails after the charge: no partial write. Then once by retry, once by webhook only.
4. Same key with another amount: 409, no Stripe request. Missing or invalid key: 400, none.
5. 500 from Stripe after charging, and replayed: found by listing. 500 with nothing charged: stays pending.
6. The saved card changes between try and retry: the same parameters are sent.
7. Decline and authentication required: 422, same key declines again without a request, a new key works. Invalid request on the first try and on a retry.
8. 30 hours later with Stripe's keys cleared: charged earlier → credited, no new charge; never charged → expired, no create request.
9. Onboarding twice with different keys: one charge. After a decline: can charge.
10. **Cross-tenant:** organisation B sends A's key: its own attempt, A's row and balance unchanged, and the answer reveals nothing about A. A signed event whose `topupId` belongs to another organisation credits nobody.
11. Member role 403, and suspended, overdue or deleted organisation 402, with no row and no Stripe request.

*Credit and refunds*

12. **PG** Webhook before, during and after the response, and three at once: one credit. Late success after declined and expired.
13. An old payment without `topupId`: no credit. Wrong currency or amount: no credit.
14. **PG** Refunds of 1000, then 2500 in total, repeated, reversed and at once: exactly 2500 off. Refund before credit. Dispute and failed refund: balance unchanged.

*Events*

15. Turn the `it.fails` "KNOWN GAP" case in `stripeWebhook.test.ts` into a normal test. A bad signature writes no event row.
16. **PG** Ten deliveries at once: one run, no 200 before it finishes. Failure then redelivery. A claim 9 minutes old → 409; 11 minutes old → exactly one takes over.
17. All CAL-070 cases in `orgDeletion.test.ts` still pass **with the same event id on redelivery**. Today's helper makes a new id each time, so it would miss a broken claim.
18. Each order of created, updated and deleted ends in Stripe's state. A stalled handler doesn't win. `payment_failed` after payment changes nothing and sends no email.
19. Old and new subscription: all four combinations of live and dead.

*Browser and report*

20. `topupKey`: kept on pending, cleared on a final result, replaced on `topup_unfinished`, storage blocked.
21. The report on seeded old and new payments, and proof that it sends only GET requests and writes nothing.
22. By hand, Stripe test mode, built bundles: double click, reload during payment, decline card, authentication card `4000 0027 6000 3184` (number from memory), refund, `stripe events resend`.

### Risks and rollback
- **Two different keys can still mean two charges** if the first attempt finished in between and its answer never reached the browser. That looks the same as wanting a second top-up. The balance shows the first one.
- **A customer can be blocked for up to 23 hours** if Stripe keeps answering 500, or the card was removed after an unknown outcome, and no payment is found. Safer than a second charge; support can explain it.
- **Missing Stripe event settings.** Without `payment_intent.succeeded`, credit still comes from the response or a retry, but not if the customer never returns. The report finds those.
- **More Stripe requests** for each subscription event, two or three. Volume is low.
- **Deploy order:** billing before the frontend. The old backend ignores the key, so the new frontend alone gives no protection. An old page with the new backend gets 400, "Reload the page and try again", and isn't charged.
- **Rollback:** revert; no data to undo. The old code ignores pending rows. A payment still pending at that moment is credited only by the new code or an operator.
  Rolling back only the backend brings double charging back.

### Order
Task 1, then 2, security review, merge. Then 3 and 4 in parallel against the answers in section 1, 6 alongside, then 5 and a second security review.
Before go-live: K3 and test 22.

### Size
About 200 lines of code for PR 1 and 400 for PR 2, the frontend being about 120 of those, plus about 700 lines of tests.

## Decisions for Kavinda

| # | Question | Recommendation |
|---|---|---|
| K1 | When we refund a top-up in Stripe, should the credit come off by itself? | **Yes, for refunds.** Otherwise the customer keeps the money and the credit. For disputes, only record them: they can still be won, and an operator should decide |
| K2 | Some cards need the customer to approve each payment (3-D Secure). Today these top-ups are declined. Add the approval window now? | **Not now.** They stay declined, with nothing charged. Do it as its own item before selling in Europe or India, where it is common (from memory) |
| K3 | Someone must set the events in the Stripe Dashboard | **Yes, at deploy.** Our checklist (`docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:20`) lacks `checkout.session.completed`. Also needed: `customer.subscription.created/updated/deleted`, `invoice.payment_failed`, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `refund.failed`, `charge.dispute.created` |
| K4 | Old payments without credit | **Run the report once before go-live** and decide each case by hand. We aren't live, so I expect none or only tests. Nothing is credited or refunded automatically |

K1 and K2 are needed before PR 2. PR 1 needs no decision.

## Found on the way (suggested backlog items, not part of this work)

| # | Item | Evidence |
|---|---|---|
| F1 | Onboarding can't be finished after paying: it starts provisioning before the business profile exists. High, before go-live. The fix starts buying numbers, so ask Kavinda (D-010) | run |
| F2 | A subscribed customer can check out again and pay for two subscriptions. High, before go-live. Section 4 only records it | `billing.ts:70-101`, read |
| F3 | The billing page offers automatic top-up, transactions and "pay now", whose routes don't exist, and onboarding says usage is deducted from the balance, but nothing deducts it. High, before go-live | `frontend/src/app/actions/billing.ts:67,126`, `billing-status.ts:66`, `PaymentStep.tsx`, read |
| F4 | Metered usage can be billed twice after a Redis failure, and too little is billed after a month change until usage passes last month's total | `usageReporterWorker.ts:76-97`, read |
| F5 | Dunning never starts: nothing creates its rows. If started, an invoice already paid would count as a failed retry | `lib/dunning.ts:142`, `dunningWorker.ts:159-169`, read |
| F6 | An "active" subscription event also reactivates an organisation that we suspended | `billing.ts`, subscription handler, read |
| F7 | Operators have no tool to add or remove credit | no such route, read |

## What was run

In a scratch copy with Postgres 17, the real Prisma client and Stripe library, and a fake Stripe. Real Stripe was never contacted; only its public documentation was read.
- **Today's code:** everything in "Problem" except the onboarding reload. The 100 existing billing tests pass.
- **A prototype of sections 1 to 3 on the unchanged schema:** one charge and one credit in 11 cases, including eight simultaneous requests, lost answers, a 500 after charging, a changed card,
  cleared Stripe keys, late success and repeated onboarding; one more where nothing had been charged. Refund totals, ten simultaneous deliveries, failure and redelivery, and takeover after a crash also passed.
- **Subscription state:** a stalled handler left the wrong status without the second read, and the right one with it.

**Not run:** the rules for two subscriptions, invoices and disputes, the report, the frontend, Docker and the bundles. The fake follows Stripe's documentation, so it can't prove how Stripe really behaves.

## Log
- 2026-12-25 architect: spec and plan written; today's code and a prototype run in a scratch copy
- 2026-12-25 backend-dev: task 1 (CAL-026) built in `lib/webhookEvents.ts`, `lib/subscriptionSync.ts` and `routes/billing.ts`; no top-up or refund events. Differences from section 3 and 4:
  only event types with a handler are recorded, so PR 2's types can still be resent; a sync sets ACTIVE on a suspended or cancelled organisation only if the event itself did so before,
  and PAST_DUE only over ACTIVE or TRIAL; a checkout or event whose subscription isn't active in Stripe activates and provisions nothing; `payment_failed` doesn't bring back a cancelled
  subscription or change status for another subscription's invoice (it still emails), and repairs a PAST_DUE left by a failed delivery when the invoice is paid.
  Claim and ordering cases run on Postgres 17 with a fake Stripe: all passed; without the second read the stalled-handler cases fail.
- 2026-12-25 qa: a guard now stops every test from reaching outside this machine (`tests/_setup`, own commit). CAL-026 tested: plan tests 15 to 19, every organisation status against every event,
  and `tests/integration/stripe-events.check.mjs` on Postgres 17 (locking, takeover, a process killed at each step); it needs a CI step (task 6). No new defect that blocks PR 1.
  Known gaps pinned with `it.fails` in `stripeEvents.test.ts`: the two-live audit row can be written twice; cancelling the kept one of two live subscriptions cuts off a customer who
  still pays for the other; a failed invoice moves a suspended or cancelled organisation to PAST_DUE (the last two as before CAL-026).
- 2026-12-27 frontend-dev: task 4 (section 5) built: `lib/topupKey.ts` (key and amount per organisation and user, and `payTopup`), `addCredits` replaces `chargeFirstTopUp`. Differences: the button shows the stored amount and another amount is never sent; a stale "Check" button sends nothing; a declined onboarding card gets a new card form. tsc clean, no new eslint errors; `payTopup` run with stubs, pages not run in a browser.
- 2026-12-27 backend-dev: task 3 built in `lib/credits.ts`, `services/topup.ts`, `scripts/topupReport.ts` and `routes/billing.ts`. K1 not approved: no `applyRefund`; a refund, failed refund or dispute writes one audit row.
  Differences from sections 1, 2 and 6: `alreadyApplied` isn't set when the webhook credits a payment that the same request made; any unexpected error answers 202;
  a customer that Stripe doesn't have counts as no payments, so its attempt can expire; the report marks `NOT CREDITED` when the paid total is higher than the balance's total.
  12 cases run on Postgres 17 with a fake Stripe: passed. 7 old tests fail on the new contract, for qa.
- 2026-12-27 qa: task 5 done: tests through the route and webhook, `topupKey` and the action's answers, and `tests/integration/topups.check.mjs` (15 cases, Postgres 17, Node 20 and 22; step added to `ci.yml`). Test 14 is replaced: money going back writes one audit row and changes no balance. Blocks the merge: the root suite fails because `scripts/topupReport.ts` imports `dotenv/config`, which the guard tests take to be a server entry point. Pinned with `it.fails`: a failed refund or dispute of a paid top-up that isn't credited yet leaves no audit row. Not run: the screens in a browser, Postgres 15, Docker, real Stripe (test 22).
