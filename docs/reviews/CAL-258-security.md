# CAL-258 security review: everyone pays in US dollars

**Verdict: PASS WITH NOTES**

Branch `cal-258-us-dollars`, commits 15971a7 and 02adb44, reviewed 2026-12-28 against `origin/cal-255-onboarding-after-paying`.
*Run* = tried here. *Read* = by reading only. Stripe was not called. Nothing here holds the merge.

## Findings

### 1. Low: a payment page opened before the deploy still converts
`services/billing-service/src/services/stripe.ts:282` (*Read*)

The setting is fixed when a page is created. We set no expiry, so an older page can be paid for up to 24 hours (Stripe's default). It is closed only if the same customer starts a checkout again. A
customer who pays on it is charged in their own currency with the fee, and, as the new comment in the code says, for later upgrades too. This change doesn't correct such a subscription.
Callora isn't live, so no real customer is affected if this is deployed before launch.
*Fix:* none in code. If it is ever deployed after launch, expire the open pages in Stripe right after the deploy.

### 2. Low: US dollars also depends on how the prices are set up in Stripe, which the docs don't say
`docs/ops/DEPLOY_PROD.md`, "Changing plan" (*Read*)

The setting stops Stripe's automatic conversion only. The currency itself comes from the plan's price. The docs ask for prices "in the same currency", not in US dollars, and a price that has extra currencies
set by hand can still be shown in one of them, without this setting having a say. Nothing in the code checks either.
*Fix:* say in the runbook that every plan and metered price must be in US dollars, with no other currencies added.

### 3. Info: the account's own setting stays on
`docs/ops/DEPLOY_PROD.md` (*Read*)

Without the parameter, Stripe uses the account's setting. Callora's code always sends it, but a payment link or page that an operator makes in Stripe's dashboard would still convert.
*Fix:* add to the runbook: switch Adaptive Pricing off in the live account as well.

## The questions

- **Is every way to start paying covered?** Yes. One function creates Checkout pages, and only `/checkout` uses it (*Read*).
  - Customer portal: it doesn't start a subscription for a new customer; it manages an existing one, which keeps its currency.
  - Top-ups: a direct charge with `usd` written in the code. A payment in another currency isn't credited.
  - Saving a card in onboarding: charges nothing.
  - Plan changes, retries of failed payments and metered items: they use the existing subscription or invoice.
  - The code creates no payment links and no invoices of its own.
- **Is the parameter valid?** The installed library (17.7.0) has it in its types, and the type check of billing-service is clean (*Run*). The types were added with API version `2024-11-20.acacia`, while
  the client is pinned to `2024-06-20`, so the types alone don't prove that Stripe accepts it there. The runbook records a sandbox checkout with a Canadian visitor charged in US dollars; I rely on that
  and didn't repeat it. If Stripe refused it, checkout would fail with an error and charge nothing.
- **Would the test catch a removal?** Yes. In a copy outside the repository, the test fails when the line is removed and when it is set to `true`; the other 22 in the file pass (*Run*). It checks what we
  send, not what Stripe does with it. All 883 tests of billing-service pass on the branch (*Run*).
- **Do the docs reveal anything?** No. They hold sandbox amounts, a decision and a test result: no keys, account or customer ids, addresses or card data.
- **Other rules:** access to `/checkout`, tenant scoping, secrets, webhooks and spend caps are unchanged, and no off-limits file is touched.

## Summary

The change does what D-027 asks: every payment page Callora creates now tells Stripe not to convert, and every other way to pay is in US dollars or follows the existing subscription. It can be merged. Before
launch, make sure in Stripe that all prices are in US dollars only and that Adaptive Pricing is off in the live account, and deploy this before the first real customer so that no older page is left open.

## After the review (main session)

Not rechecked by the reviewer.
- **1:** nothing to do: Callora has no customers yet, and this ships before launch.
- **2, 3:** added to `docs/ops/DEPLOY_PROD.md`.
- Stripe accepted the parameter with the pinned version: the sandbox page showed US dollars only, from the same place where it showed Canadian dollars before.
