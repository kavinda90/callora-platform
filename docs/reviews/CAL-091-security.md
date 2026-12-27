# CAL-091 security review: a top-up is charged once and credited once

Branch `cal-091-topup-charge`, commit be4016c against `origin/main` (2625e51). Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. It can be merged. Fix finding 1 first if possible, and in any case before go-live: it is one line and a test.

*Run* means tests or a probe in a temporary copy, with a fake Stripe on loopback. *Read* means by reading only. The real Stripe was not used, so how it behaves is taken from the plan.

## Findings

### 1. Medium: one retry path says "nothing was charged" without making sure
`services/billing-service/src/services/topup.ts:262-267`. A retry that finds the payment as `requires_payment_method` declines the attempt at once. For `requires_action` and `requires_confirmation` (line 257) the payment is cancelled first, so it can't succeed later; here it isn't. If the first request is still running and Stripe lists the payment in that state for a moment, the customer reads "nothing was charged", the browser drops the key, and the next press is a second payment. Both payments are then credited, so no money is lost, but the customer paid twice. *Run*: with the fake Stripe showing that state during the first request, two charges and $50 of credit. Whether the real Stripe ever shows it is not known.
*Fix:* cancel a `requires_payment_method` payment too before declining. If the cancel fails, the attempt stays pending, as in the other branch. With that line the probe's payment is cancelled and all existing tests still pass, so no test covers this today: add one.

### 2. Low: an attempt can expire while its last request is still running
`services/billing-service/src/services/topup.ts:204`. A payment may still be sent just before the 23-hour limit, and a check just after it expires the attempt as soon as the list is empty. If that last request is still under way, the customer is told that it didn't go through, and can pay again. The window is under a minute, once per attempt, and a late payment is still credited. *Read.*
*Fix:* stop sending payments at 22 hours and expire at 23. In between, answer pending.

### 3. Low: a customer that Stripe doesn't find counts as "no payments"
`services/billing-service/src/services/topup.ts:192-193`. That isn't certain if the customer was deleted in Stripe after paying, or if the Stripe account was changed. After 23 hours the attempt expires although it may have been paid. The event still credits it, and a new charge for the same missing customer fails, so a double charge is unlikely. *Read.*
*Fix:* write an error log when this happens, so that an operator looks.

### 4. Low: a payment with another amount blocks top-ups for good
`services/billing-service/src/lib/credits.ts:82-88` and `services/billing-service/src/services/topup.ts:252`. The refusal is right, but the attempt stays pending, never expires because the payment is found each time, and every new top-up gets `topup_unfinished`. *Run.* It can't happen with the payments this code makes. The report shows it as `NOT CREDITED` and `UNFINISHED`, but operators have no tool to close it.
*Fix:* none needed now. Describe the case next to the report in `docs/ops/DEPLOY_PROD.md`.

### 5. Low: after a reload, onboarding asks for a card before it checks the earlier payment
`frontend/src/app/onboarding/_steps/PaymentStep.tsx:220`. The button says "Check $25 payment", but the card form must be filled in first. If the earlier payment was never made, the earlier card is charged, not the one just entered. The amount is right and it is charged once. *Read.*
*Fix:* when an attempt is unfinished, check it before saving a card.

## Answers
- **Charged twice.** One key gives one charge: the row is saved before charging, a retry lists before it sends, and Stripe's key is our row id. Eight requests at once, with one key or with eight, gave one charge on PostgreSQL (*run*). Left are finding 1 and the risk in the plan: a new key after the first payment finished and its answer was lost.
- **Another amount than shown.** The browser sends only the amount on the button, and the server refuses another amount for a key (*run*).
- **Credit.** Balance, row and audit row are saved together, under a lock. Route and event together, repeated events, late success, a failed save and a killed process each gave one credit (*run*). No credit without a signed event or Stripe's own answer, and none without a saved attempt of the same organisation.
- **A payment that is still running.** `processing`, a key in use, 429, 5xx, a timeout and a wrong key all stay pending (*run*). The exception is finding 1.
- **23 hours.** Stripe keeps keys for at least 24 hours from first use, which is never before our row, so the limit is on the safe side (*read*).
- **The list.** All pages are read. A failure on any page sends no payment (*run*). A slow list only leads to "couldn't confirm", and the key stays. An incomplete list is harmless before 23 hours, because the same key is sent again.
- **Other organisations.** The row id and every query for a customer hold the organisation of the login. Another organisation's key or attempt id changes and reveals nothing (*run*). The unfinished key is shown only to admins of the same organisation.
- **Roles and blocked organisations.** Members get 403, and blocked or deleted organisations 402, before anything is saved (*run*). A payment that was already made for them is still credited; for one marked for deletion, a row is left for an operator.
- **The browser.** It keeps the key and the amount under the organisation and user id, so another user doesn't get it (*run*). No card data.
- **Private text.** Answers hold only Stripe's text for card errors. Logs and audit rows hold ids, amounts and codes (*run* and *read*).
- **Order of events.** A failure after a success takes nothing back, and a success after a decline is credited (*run*). Refunds and disputes leave an audit row, also before the credit.
- **Blocked for good.** Only finding 4. Otherwise at most about 23 hours, as the plan accepts.

## Do the tests prove it?
Each of these was broken in the copy, and at least one test failed: Stripe's key, list before sending, the 23-hour limit, invalid request on a retry, the one-unfinished rule and its organisation filter, first top-up only once, cancel before decline, the same card on a retry, decline only while pending, the amount check, the organisation in the credit query, and the admin role. Without the row lock, 2 of the 15 PostgreSQL cases fail. Missing: the test for finding 1.

## Checks
`topup.test.ts` and the two browser key tests pass. The PostgreSQL check passes 15 of 15 on a private PostgreSQL 17. That server lacks the vector extension, so its tables came from the schema file, not the migrations. I didn't rerun the full suites, or try the screens in a browser. No off-limits file, migration, dependency or secret in the diff. The signature check still comes first. The uncommitted generated Prisma files aren't part of the branch.

## Older than this branch
- A refund in Stripe leaves the credit in place (CAL-235, K1 not approved).
- Onboarding still stops after paying (CAL-107). A new try doesn't charge again now.
- No code spends credit (CAL-109).

## Summary for the human
The change does what it promises: in every case I ran with one key, the customer paid once and got the credit once, also when servers died or messages came late, twice or in the wrong order. One gap is worth closing: on one retry path the customer is told that nothing was charged without first cancelling the payment, which could lead to a second payment if Stripe behaves in a way we can't rule out. The other notes are rare or small. Before go-live, set the Stripe events from the checklist, go through the list in Stripe's test mode, and run the report once.

## After the review (main session)
1. Fixed, with a test. 2. Fixed, with a test. 3. Fixed. 4. Noted in `docs/ops/DEPLOY_PROD.md`.
5. Fixed: an unfinished payment is checked before a card is asked for. Not tried in a browser.
