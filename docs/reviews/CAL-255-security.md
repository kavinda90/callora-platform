# CAL-255 / CAL-256 security review: onboarding after paying, readable billing pages

**Verdict: PASS WITH NOTES**

Branch `cal-255-onboarding-after-paying`, commit 3ea0cb6, reviewed 2026-12-28 against `origin/main`.
*Run* = tried here. *Read* = by reading only. Nothing here holds the merge.

## Findings

### 1. Low: a customer who finished onboarding can't add a card for top-ups
`frontend/src/components/payg-billing-controls.tsx:166`, `frontend/src/app/onboarding/page.tsx:27` (*Read*)

The billing page says "Add one from Onboarding", but `/onboarding` sends a finished customer back to the dashboard. The payment step there is the only page that saves this card; a card saved by
Checkout belongs to the subscription and doesn't count. The same card is required by `/api/me/provisioning/retry`, whose button is also only in the wizard. So if the number purchase fails
after paying, the customer needs an operator, who can retry it.
This was already so for everyone who finished onboarding. The old reset happened to reopen the wizard after paying, and this branch closes that way in. The plan and the caller's settings aren't affected.
*Fix (separate item, or with CAL-107 and CAL-109):* let the billing page save a card, and change the text. Offer the retry on the settings page.

### 2. Low: the billing page contradicts what the docs now say about cancelling
`frontend/src/components/plan-controls.tsx:92`, `docs/backlog.md` (CAL-253), `docs/ops/DEPLOY_PROD.md` (*Read*)

The docs now say that cancelling in the portal works while a lower plan is scheduled, and that the billing page explains it. The page says the opposite: to cancel, "keep" the current plan first.
A customer is told to take a needless step, and one who stops after it stays on the higher price. *Fix:* say that the subscription can be cancelled in the customer portal, or keep CAL-253 open for the text.

### 3. Info: one message on the payment issue page is still pale
`frontend/src/app/(dashboard)/billing/dunning/dunning-actions.tsx:61` (*Read*)

The result of "Pay Now", including a failed payment, is still `text-amber-300` or `text-emerald-400` on a light page. *Fix:* the `-700` shades, as elsewhere in this branch.

## The questions

- **Did anything rely on the reset?** No. Only the dashboard layout and the onboarding page act on the step; the checklist only asks whether it is still `verify_email`. The purchase of a number is
  started by the Stripe event itself, whatever the step. `sandboxMode` is separate and was never changed by paying. Calls don't read the step.
- **Can a paying customer set up what they need?** Yes, except for finding 1. The caller's name, company and instructions are in the settings, live mode is in the dashboard checklist, and a call
  without instructions is refused with a pointer to the settings. Live mode still has to be switched on by the customer, as before.
- **Null values:** the condition would skip a null, but the column is required and has a default, in the schema and in the first migration. Every other value moves to `setup_caller` as before.
- **Tenant isolation and races:** the write is still limited to the organisation of the event and to one not marked for deletion. The condition is part of the write, so finishing onboarding at the
  same moment isn't undone.
- **Tests:** `stripeEvents.test.ts` passes, 212 tests, with both new cases (*Run*). The type check of billing-service reports nothing (*Run*).
- **Colour classes:** only class names and one link text changed; conditions, handlers and forms are the same (*Read*).
- **Docs:** no secrets, account or customer ids, addresses or personal data in the added lines.
- **Off-limits files, secrets, webhook signatures, compliance checks:** not touched.

## Summary

Someone who finished onboarding during the trial and then pays now keeps their dashboard. The change is one condition on one write, and nothing else depended on the old behaviour by design. It does remove an
accidental way back to the only page that saves a card for top-ups, so that gap should get its own item before go-live. The text about cancelling on the billing page should be brought in line with the
sandbox result. Both can follow after the merge.

## After the review (main session)

Not rechecked by the reviewer.
- **1:** CAL-257. The billing page no longer sends people to a page they can't open.
- **2, 3:** fixed.
