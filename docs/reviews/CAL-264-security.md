# CAL-264 security review: customers can choose their first plan

**Verdict: PASS WITH NOTES**

Branch `cal-264-choose-plan`, commit f8e839c, reviewed 2026-12-28 against `origin/main`.
*Run* = tried here. *Read* = by reading only. Stripe was not called. Nothing here holds the merge; finding 1 should be settled before go-live.

## Findings

### 1. Medium: a first payment that isn't completed can leave the customer without any offer
`services/billing-service/src/services/planChange.ts:99`, `services/billing-service/src/lib/subscriptionSync.ts` (`save`) (*Read*)

`firstPlans` offers nothing once a subscription id is stored. The id is also stored for a subscription that is `incomplete`, and it stays when that one becomes `incomplete_expired`. Such a customer has
never paid, but the billing page then shows neither the offer nor a current plan, for good. No money is at risk, and `/checkout` itself would still let them buy: it ignores both states. Whether Stripe's page
produces this state after a declined or abandoned payment was not tried.
*Fix:* for a stored id, offer the plans if Stripe says the subscription is `incomplete_expired` (perhaps `incomplete` too), and add a test. Or show in the sandbox, with a declined card and an abandoned bank confirmation, that no id is stored.

### 2. Low: the price shown comes from our table, the price charged from Stripe
`services/billing-service/src/services/planChange.ts:100`, `frontend/src/components/choose-plan.tsx:39`, `services/platform-service/src/routes/plans.ts` (`PUT /:tier`) (*Read*)

Nothing compares `Plan.priceCents` with the Stripe price, neither the seed nor the admin API, nor this page. After a mistake the page can promise one amount, or "per month" for a price with another interval, and Stripe's page asks for another.
The customer sees Stripe's amount before paying, so nobody is charged unseen, but it is a wrong price promise. A subscriber's plan change already uses Stripe's own amounts.
*Fix:* compare amount, currency and interval when a plan is saved, or read the price from Stripe here. At the least, make it a go-live check.

### 3. Low: usage charges aren't mentioned next to the price
`frontend/src/components/choose-plan.tsx:32`, `services/billing-service/src/services/stripe.ts` (`_doCreateCheckout`) (*Read*)

If the `STRIPE_METER_*` prices are set, the checkout adds them to the subscription. The page only says "per month" and "plus tax". They are empty in the example settings, so today's text may be right.
*Fix:* before a metered price is set, say on this page what is charged on top.

### 4. Low: an operator signed in as the customer can open a checkout
`services/billing-service/src/routes/billing.ts` (`POST /checkout`) (*Read*)

Plan changes refuse such a session; `/checkout` does not, and it writes no audit row (starting the session does). Opening the page charges nothing, but it closes a page the customer has open, and
for a subscriber the answer is a link to their portal. The route is older than this branch, and `/portal` is the same.
*Fix:* call `refuseImpersonation` in `/checkout`, with its text.

### 5. Low: `success` in the address is believed
`frontend/src/app/(dashboard)/billing/page.tsx:99` (*Read*)

Anyone who opens the page with this parameter reads "Thank you", also without a payment, as a non-admin, or when the API gave no answer. The text says to reload, which keeps the parameter, so the offer
stays hidden. It grants nothing and stores nothing, and the value isn't printed. For a real buyer, hiding the offer is right.
*Fix:* add a link to `/billing` without the parameter, and show the message only if `plan` was answered.

### 6. Info: every paid plan in the table is offered
`services/billing-service/src/services/planChange.ts:101` (*Read*)

- D-028 keeps Enterprise as "Contact us", without a row. If an operator adds one, for example for a single customer, every customer can buy it here. The seed's comment warns of this; the admin API doesn't.
- The admin API accepts any text as the Stripe price. Such a plan is offered, but choosing it ends in a general error. Nothing is charged, and no Stripe text reaches the customer.
- FREE, with its placeholder price, is never offered or accepted.

### 7. Info: a second, unused way to the checkout
`frontend/src/app/(dashboard)/billing/upgrade/route.ts` (*Read*)

Nothing links to it now. *Fix:* delete it in a later change.

## The questions

- **Tenant isolation and roles:** the organisation comes from the checked session, never from input. Both routes need an ADMIN and have rate limits. `choices` holds only names, prices and quotas, not Stripe ids.
- **A second subscription or a double charge:** not found. `choices` only decides what is shown; `/checkout` asks Stripe itself each time.
  - *Stripe's event is late:* the offer may still show without `success`, but the checkout finds the subscription and answers with the portal.
  - *Two tabs or two admins:* one Stripe customer is used, older pages are closed, and one page stays open. If a page is paid meanwhile, none stays open. The tests cover this (*Run*).
  - *Had a subscription before:* the stored id stays, so there is no offer. A cancelled or overdue organisation is refused by both routes anyway.
  - *Plan given by an operator, no Stripe subscription:* the offer shows, and a purchase replaces the given plan. They pay once, but may choose a smaller plan without being told.
- **Redirect:** the address comes from Stripe's answer through our API. The browser sends only the plan, checked against a fixed list, and the return addresses come from our settings. No open redirect.
- **The removed `startCheckout`:** nothing imported it on `origin/main`. The new one checks the session through the API like the rest of the file. The frontend's type check and the linter on the three changed files
  that matter report nothing (*Run*).
- **Tests:** billing-service passes, 883 tests, and its type check reports nothing (*Run*). The page itself has no test and wasn't opened in a browser here.
- **Docs:** one backlog line, with no secrets, ids, addresses or personal data.
- **Off-limits files, secrets, webhooks, compliance checks, raw SQL, logs:** not touched.

## Summary

Customers can now buy a first plan on the billing page, and I found no way for this to lead to a second subscription or a double charge: the page only offers, and the existing checkout asks Stripe again
before it opens a payment page. The main gap is the opposite case. Someone whose first payment wasn't completed may no longer be offered a plan, so try that in Stripe's sandbox or fix it before go-live.
Also make sure that the prices in our table are the ones in Stripe, because nothing checks it. The other notes are small and can follow after the merge.

## After the review (main session)

Not rechecked by the reviewer.
- **1:** the plans are offered again while the stored subscription is `INCOMPLETE`, with a test. A declined card in the sandbox is still to be tried.
- **3, 6:** the page mentions charges by use and offers only Starter and Pro.
- **2, 4, 5, 7:** CAL-265.
