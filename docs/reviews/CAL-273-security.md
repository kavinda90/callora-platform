# CAL-273 security review: one contact address, extra charges only with consent

**Verdict: PASS WITH NOTES.** It can be merged. Correct finding 2 in the backlog row, best before merging.

Branch `cal-273-address-and-extras`, commit 221d301, reviewed 2026-12-28 against `origin/main` (d81fcab). Website texts and docs only.
Checked by reading the code. The 19 existing tests of the usage report were run and pass. No server, database, Stripe account or `.env` file was used, so the settings on the real server are unknown.

## 1. Is the new pricing answer true?

**Yes, as long as the `STRIPE_METER_*` prices stay unset** (finding 1).

| Claim | Result |
|---|---|
| Calls stop at the limit | True. Every call goes through `services/calling-service/src/services/callClaim.ts:128`, and one database update checks and counts it. Calls at the same moment can't pass together. |
| Leads stop at the limit | True, with a small overshoot. A search is refused once the limit is reached (`services/lead-service/src/routes/internal.ts:225`), but it checks for one free lead and may then add up to 20. Nothing is charged for them. |
| Until the next month | True for paid plans: the count restarts each calendar month (`shared/src/quota/index.ts:69`). A trial's 25 calls and 50 leads are for its whole life, which the pricing page says correctly. |
| Subscription | Starts on Stripe's payment page. An upgrade is charged only if the amount the customer saw still applies (`services/billing-service/src/services/planChange.ts`). |
| Top-ups and onboarding's $25 | Charged only after an admin presses a button that names the amount. The only code that charges a saved card for credit is `services/billing-service/src/services/topup.ts:225`, and only `POST /credits/topup` (admins only) calls it. No automatic top-up exists. |

## Findings

### 1. Medium, not from this branch: a setting can start charges without consent
`services/billing-service/src/routes/billing.ts:664`, `services/billing-service/src/services/stripe.ts:410` and `:259`, `services/billing-service/src/workers/usageReporterWorker.ts:109` and `:147`

If someone sets the `STRIPE_METER_*` prices, Callora adds them to existing subscriptions at the next Stripe event, without asking the customer.
The hourly job then bills leads from the first one, not only those above the plan, and an hourly rent for each phone number. The website's promise would be false.

It can't happen with today's compose files, because none of them passes these settings to the billing service. But `docs/ops/DEPLOY_PROD.md:181` tells the operator to test
with them, and the admin page marks three of them as required (`services/platform-service/src/lib/secretCatalog.ts:41-43`).

*Fix:* add to CAL-273 that these prices stay unset until consent is built, and that the code must then check the consent before it adds a price or reports usage. Say the same in `DEPLOY_PROD.md`.

### 2. Low: the backlog row says that automatic top-up is shown as on. It is shown as off
`docs/backlog.md:87`

The database default is on (`shared/src/prisma/schema.prisma:950`), but `GET /credits` doesn't send that field (`services/billing-service/src/routes/billing.ts:405-408`).
So the button says "Auto-recharge: OFF" (`frontend/src/components/payg-billing-controls.tsx:138-140`). The rest of the row is right: no code runs it, nothing spends the credit, and the default must be off before anything charges.

*Fix:* "the database has automatic top-up on by default, although the page shows it as off and no code runs it".

### 3. Low, already known (CAL-109): onboarding contradicts the new answer
`frontend/src/app/onboarding/_steps/PaymentStep.tsx` ("Every call, lead-discovery search, and email send is deducted from this balance") and `frontend/src/app/onboarding/wizard.tsx:359`

The website says that calls are part of the plan. Onboarding asks for $25 and says that every call is taken from it, which no code does. The customer agrees to the $25, but on a wrong description.

*Fix:* with CAL-109, before go-live. D-031 is a reason to do it first.

### 4. Low: CAL-263 is out of date
`docs/backlog.md:83` still lists "three contact addresses on two domains" and "only the homepage mentions charges by use". This branch settles both. Remove them from the row.

## 2. Old addresses

None left: no `sales@callora.ai` and no address at `@callora.com` in `frontend/src` or in the emails. All contact links use hello@callora.ai.
The emails' sender stays `noreply@callora.ai` by default, which is not a contact address.

Not addresses, but the old domain is still public in the API description (`services/api-gateway/src/openapi.ts:19` and `:22`), in the lead search's browser name (`services/lead-service/src/lib/publicPage.ts:43`)
and in `docs/public/`. The admin page's example sender is at `callora.io` (`services/platform-service/src/lib/secretCatalog.ts:50`). These fit CAL-009.

## 3. Decision, backlog and private data

- D-031 matches what the owner decided, and its statement about today's limits is true.
- CAL-273: the score is calculated correctly (4×4÷3 = 5.3), and "needs-approval" is right. See findings 1 and 2.
- The diff has no secret, key, customer data or private address. hello@callora.ai is meant to be public.
- No off-limits file, sign-in, webhook, do-not-call or tenant code is changed. The generated Prisma files that are changed in the worktree are not in the commit and must stay out.

## Summary

The branch does what the owner asked. Calls and leads stop at the plan's limit, and today nothing is charged without the customer pressing a button or paying on Stripe's page.
The one thing to watch is the group of `STRIPE_METER_*` prices: setting them would charge existing customers for use without asking, so they must stay unset until CAL-273 is built.
The backlog row should also say that automatic top-up is shown as off, not on.

## After the review (main session)

Not rechecked by the reviewer.

- **Finding 1:** the deploy guide and CAL-273 say that the usage prices stay unset, and the admin page no longer marks them as required.
- **Findings 2 and 4:** the backlog rows are corrected.
- **Finding 3:** stays open in CAL-109.
