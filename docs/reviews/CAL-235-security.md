# CAL-235 security review: a refunded top-up takes its credit off

Branch `cal-235-topup-refund`, commit 870d26f against `cal-242-deploy-check`. Approved in D-023 (2). Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. I found no way for a customer to have credit taken off twice, get credit they didn't pay for, or touch another organisation. The findings are low and need not block the merge.

*Run* means the project's tests, or extra tests in a temporary copy. *Read* means by reading only.

## Findings

### 1. Low: a refund is dropped without a trace if the charge's metadata was removed before the top-up was credited
`services/billing-service/src/lib/credits.ts:169` looks at the payment only if the charge itself says `credits-topup`. Line 174 then passes the charge's empty metadata on, so `recordTopupEvent` finds no organisation and writes no audit row.
*What happens (run):* the refund arrives before the credit and the charge's metadata is empty. The event is answered 200, the late payment event adds the full credit, and the customer keeps it. Only someone with access to our Stripe account can cause this. A later refund event for the same payment puts it right, and by reading, the report shows `CREDIT NOT TAKEN OFF`.
*Fix:* if nothing is credited and the charge doesn't say `credits-topup`, read the payment from Stripe and use its metadata, as `recordTopupEvent` already does for failed refunds and disputes.

### 2. Low, for the future tool: credit given back by hand must be a `REFUND` row
`services/billing-service/src/lib/credits.ts:180-187` counts only `TOPUP` and `REFUND` rows of the payment. Suppose a refund fails, and an operator gives the credit back by changing the balance or with a row of another kind. The next refund of the same size then takes nothing, and the customer keeps the credit (*read*). `docs/ops/DEPLOY_PROD.md:161-163` says there is no tool, but not this.
*Fix:* write in the guide and in a backlog item for the tool: give credit back under the ledger's lock, with a positive `REFUND` row that has the payment's id in `ref`, and an audit row. The sums and the report are then right without other changes.

### 3. Low, older, now easier to reach: a balance below zero is shown as "ACTIVE"
`frontend/src/app/(dashboard)/billing/page.tsx:34` and `services/auth-service/src/routes/me.ts:97` call a balance low only if it is above zero. After a refund the customer sees a minus amount with a green "ACTIVE" and no banner (*read*). Zero already did this. No money is at risk: nothing spends or checks this balance today.
*Fix:* drop the `> 0` in both places, or show "below zero" separately. Whatever later spends credit must refuse at zero and below.

### 4. Low: cases without a test
The code does the right thing in each (*run*), but no test of the branch would notice a change: Stripe answers with an error while the payment is read for a refund; a new refund after a failed one; a refund of a second payment for the same attempt; a closed organisation.
*Fix:* add them to `topup.test.ts`.

## The questions

1. **Twice, too much, wrong organisation: no.** The total refunded so far, capped at what was credited, minus earlier `REFUND` rows, is worked out under the ledger's lock. Repeated, reordered, partial and simultaneous events are right (*run*, PostgreSQL).
   - The organisation comes from our own `TOPUP` row, not from metadata. Metadata edited to name another organisation changed neither balance; only the audit row went to the organisation named (*run*).
   - Refunding a second payment with the same attempt id, or one in another currency, changes no balance and leaves an audit row (*run*).
   - After a failed refund the credit stays off, as planned. A new refund takes only what goes beyond the amount already taken: failed 1000, then 500 takes nothing, and a total of 2500 takes 1500 (*run*). In the first case the customer is 500 short until an operator acts; the report is meant to show it. See "Not checked".
2. **Keeping credit, or unpaid credit: no**, except finding 1. The credit-first step uses the same `grantTopup` as the webhook: the payment must have succeeded, in US dollars, with the amount asked for, for a saved attempt of that organisation. If the process stops between credit and refund, the event isn't marked done and is handled again.
3. **Locks.** No Stripe call is made while the ledger is locked (*read*). Both transactions lock the ledger first, and I found no opposite order. Reading the payment takes at most about 20 seconds (10 seconds, one retry). On an error the webhook answers 500 and releases the event, and the next delivery credits and refunds correctly (*run*). Waiting too long for the lock also ends in 500, with nothing written (*read*).
4. **Closed or deleted organisations.** A closed one is handled like any other (*run*). If its rows are gone, only an audit row is written; that table has no foreign key, so the event doesn't fail forever (*read*). Negative balance: finding 3.
5. **Other readers of `CreditTransaction`: none misreads `REFUND`.** Only billing-service reads the table. `topup.ts` looks for an attempt by id or by `TOPUP_PENDING`; the report separates the kinds.
6. **Personal data: none.** The new rows hold amounts, the payment's id and the organisation's id; the report the same plus dates. Stripe errors go through `stripeErrorForLog`.
7. **Do the tests fail when a protection is removed? Yes** (*run*):

| Removed | `topup.test.ts` | `topups.check.mjs` (PostgreSQL, in CI) |
|---|---|---|
| The lock | passes, as its header explains | 2 of 18 fail |
| Subtracting earlier refunds | 1 fails | 2 fail |
| Credit first | 1 fails | 1 fails |
| The cap at what was credited | 1 fails | passes |

Also in order: signature check, raw body and one claim per event are unchanged; no key from the environment; no raw SQL with inserted text; no off-limits file changed.

## Run
Billing tests 839 of 839; `topups.check.mjs` 18 of 18 on a private PostgreSQL 17; typecheck of billing-service clean. The private database had no `vector` extension, so its tables were made from the schema with that column as text, not by the migrations. This branch has no migration.

## Not checked
- Real Stripe. **Please check in test mode that a charge's `amount_refunded` goes down again when a refund fails.** The report's `TOO MUCH TAKEN OFF`, and the right sum for a new refund after a failed one, depend on it. If it doesn't go down, a repeated refund takes the credit twice and the report shows nothing.
- That the live webhook sends `charge.refunded`. Without it nothing is taken off; only the report shows it.
- The whole test suite, the frontend in a browser, and the built `io` image.

## Summary
Refunding a top-up in Stripe now takes exactly that part of the credit off, once, from the right customer, also when Stripe's messages come twice, late or at the same moment. If Stripe is unavailable, the refund is handled when the message comes again. A refund that fails later keeps the credit off until someone corrects it, and there is no tool for that yet. Before go-live, try a refund in two parts and a refund that fails in Stripe's test mode, and run the top-up report after each.

## After the review (main session)
1. Fixed: the payment in Stripe decides whether it is a top-up, not the charge's copy of its metadata.
2. In the deploy guide, with the test-mode check for a failed refund. The tool is CAL-245.
3. Fixed in the billing page and `/api/me`: a balance below zero no longer shows as active.
4. Tests added, except a Stripe error while reading the payment.
