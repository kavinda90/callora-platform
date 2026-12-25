# CAL-071 and CAL-101 — An overdue customer can pay in the app

needs-approval: yes (it lets customers pay, and changes who gets into the app) · type: bug, money · owner: backend-dev, frontend-dev, qa ·
services: billing-service, auth-service, crm-service (only if Q1 is yes), frontend · migration: none

## Spec

**Problem.** An organisation in `PAST_DUE` is refused by every billing route (`billing-service/src/middleware/requireAuth.ts:32-37`), so it can't
see what it owes, pay, or change its card. Separately, `/portal` only knows the Stripe customer of a subscription, so a pay-as-you-go (PAYG)
customer is probably refused too (CAL-101, `billing-service/src/routes/billing.ts:113-116`).

**User story.** As an admin whose payment is overdue, I can sign in, see what I owe, pay it, manage my card, take or delete my data and reach a
person. I get the app back right after paying.

Markers: **[code]** read in this worktree, with file and line. **[assumed]** not verified. Nothing was run.

### What a customer meets today

Login has no status check, so every status can sign in and lands on `/dashboard` **[code** `frontend/src/app/(auth)/login/page.tsx:29`**]**.

| Status | How it is reached | What happens, step by step |
|---|---|---|
| `TRIAL` | Registration (`auth-service/src/routes/auth.ts:103`), subscription `TRIALING` with no Stripe ids (`:118-125`) | Everything is open. An expired trial stays here, because the worker skips `TRIALING` (`campaign-service/src/workers/trialExpiryWorker.ts:96`, CAL-076). A `TRIAL` org with another non-active subscription does move to `PAST_DUE` (`:84-105`) |
| `ACTIVE` | A Stripe subscription event (`billing-service/src/lib/subscriptionSync.ts:138-143`), or an operator | Everything is open. PAYG: "Customer portal" on `/billing` probably answers "couldn't be opened" (CAL-101) |
| `PAST_DUE` | `invoice.payment_failed` (`billing.ts:574-587`), subscription `past_due` or `unpaid` (`subscriptionSync.ts:144-149`), expired trial, operator | 1. The dashboard shows an error card (`dashboard/page.tsx:73-80`). 2. Amber banner "Update payment method"; the button gets 402 and only refreshes the page, silently (`billing-status-banner.tsx:38-46`). 3. "Details" opens `/billing/dunning`, which says "Your account is in good standing", because nothing creates `DunningState` rows (no `create` in `services/`; `billing/dunning/page.tsx:36-44`). 4. `/billing` says "Unable to load billing data. Please sign in" (`billing/page.tsx:58-64`). 5. `/settings/data` refuses export and deletion. 6. After 14 days without an update to the organisation row: `CANCELED` (`trialExpiryWorker.ts:108-132`) |
| `SUSPENDED` | The anomaly check (`platform-service/src/risk/anomalyWorker.ts:149-152`), an operator. Dunning would, but never runs. No dispute handler exists **[code** `billing.ts:381-387`**]** | As `PAST_DUE`, with a red banner "restore by updating payment" and a button that does nothing. For an anomaly suspension the message is wrong: nothing is owed |
| `CANCELED` | 14 days `PAST_DUE`, subscription cancelled at Stripe, operator, deletion | The whole dashboard, `/billing` included, is replaced by "This organisation is closed" with `hello@callora.ai` (`(dashboard)/layout.tsx:52-62`, `actions/gdpr.ts:79-80`, `settings/data/closed-screen.tsx`). No way to pay or export |
| `PAUSED_NO_CREDIT` | Nothing sets it **[code:** only read, `auth-service/src/routes/me.ts:89`**]** | Unreachable. Every status gate would let it through, like `ACTIVE` |

No redirect loop exists today: the layout redirects to `/onboarding` only when settings answered (`layout.tsx:40-47`), and `/onboarding` goes to
`/dashboard` when it can't load (`onboarding/page.tsx:16-22`). The backlog's "sends the user to the wizard" was true before CAL-070.

**By billing mode.** No access check reads `billingMode` **[code:** only `me.ts:39-46` and platform tools**]**. What matters is which Stripe
records exist.

| Mode | Stripe records | When blocked, what is there to pay |
|---|---|---|
| `PAYG` (the default, `schema.prisma:149`) | Customer on `TenantProvisioning`; no subscription, unless one was created through the API | Nothing: top-ups are prepaid and don't change status (`billing.ts:296-317`). It can be `PAST_DUE` only through an expired trial or an operator |
| `SUBSCRIPTION` | Customer and subscription on `Subscription` | The open invoice. But the app has no page that starts a subscription (`startCheckout` and `/billing/upgrade` have no caller) |
| `BYOK` | Treated like the other two | Same rule: whatever invoice Stripe has |

A customer can have **two** Stripe customers: checkout ignores the one saved by top-up (`billing.ts:98`, `:147-166`).

### What changes

1. **Paying** happens on Stripe's own invoice page (the invoice's `hosted_invoice_url`) **[assumed:** it lets an open or uncollectible invoice be
   paid, with card authentication**]**. We start no charge, create no subscription and don't touch top-up.
2. **One blocked screen** replaces every dashboard page for `PAST_DUE` and `SUSPENDED`, built like the closed screen: no redirect, so no loop.
   It replaces today's banner, errors and dunning page for these two. `CANCELED` and deletion screens don't change.

For a `PAST_DUE` admin it shows: each unpaid invoice (amount, date, "Pay" link), "Manage card and invoices" (portal), "I've paid, check again",
export and delete (if Q1 is yes), "Sign out", `hello@callora.ai`. With no unpaid invoice it says so and asks them to contact us. If Stripe can't
be reached it says that, never "nothing owed". A member sees "Ask an admin of your organisation", sign out and the address. A `SUSPENDED` user
sees that the account is suspended, sign out and the address, with no word about payment.

### Who may use what while blocked

Applies only when the organisation is **not** marked for deletion. A marked one stays exactly as CAL-070 left it: `checkTenantSession` reports it
as `CANCELED` (`shared/src/auth/index.ts:154-160`), and only an admin reaches the privacy routes.

| Endpoint or page | `PAST_DUE` admin | `PAST_DUE` member | `SUSPENDED` | `CANCELED` |
|---|---|---|---|---|
| Sign in, sign out, password reset, contact address | yes | yes | yes | yes |
| `GET /api/me/status`, `/me/billing-mode`, `/me/provisioning-status` (as today) | yes | yes | yes | yes |
| `GET /api/billing/owed` (new: unpaid invoices of the org's Stripe customers) | **new** | 403 | 402 | 402 (Q3) |
| `POST /api/billing/portal`, frontend `/billing/portal` | **new** | 403 | 402 (Q2) | 402 (Q3) |
| `POST /api/billing/sync` (new: re-read the stored subscription; charges nothing) | **new** | 403 | 402 | 402 |
| `GET /api/privacy/status`, `GET /export`, `DELETE /delete`, `/settings/data/export` | **new if Q1** | 403 | 402 (Q2) | 402 (Q3) |
| `POST /api/me/provisioning/start` and `/retry` (**closed by this item**) | 402 | 402 | 402 | 402 |
| `/checkout`, `/credits`, `/credits/setup-intent`, `/credits/payment-method`, `/credits/topup` | 402 | 402 | 402 | 402 |
| Every other tenant API route: calls, emails, searches, scoring, campaigns, CRM, settings, analytics | 402 | 402 | 402 | 402 |

Left as they are, and open to `PAST_DUE` today: `/api/auth/me`, developer keys and audit log (`auth-service/src/middleware/requireAuth.ts:32`),
and read-only `/api/v1` with an API key (`lead-service/src/middleware/apiKeyAuth.ts:95`).

The provisioning routes are closed because today they accept any status and any role and can buy a phone number
(`auth-service/src/routes/me.ts:245-331` **[code]**). Outside blocked statuses they become admin-only.

### How access comes back

- Payment makes the subscription `active` at Stripe, which sends `customer.subscription.updated` **[assumed]**. The handler sets the
  organisation `ACTIVE` (`billing.ts:466-480`, `subscriptionSync.ts:138-143`) **[code]**.
- Status is read from the database on every request, not cached (`shared/src/auth/index.ts:94-101`), so the next page load has the app.
- Delivery normally takes seconds **[assumed]**. "I've paid, check again" doesn't wait: it re-reads Stripe and lifts `PAST_DUE` only
  (`subscriptionSync.ts:140-141`).
- With no stored subscription there is nothing to re-read. An operator restores access.

### Two status fixes needed with this (part of CAL-111)

More access for `PAST_DUE` makes these matter:
- A failed invoice moves a `SUSPENDED` or `CANCELED` organisation to `PAST_DUE` (`billing.ts:582-585`). A suspended account could then delete
  its data.
- A paid or "active" event makes a `SUSPENDED` organisation `ACTIVE` (`subscriptionSync.ts:138-143`), undoing the anomaly check.

Rule: **no Stripe event changes the status of a `SUSPENDED` organisation**, and a failed payment doesn't move a `CANCELED` one. Deleted
organisations are already excluded. A paid subscription still lifts `CANCELED`, as today.

### Acceptance criteria

*API (tests)*
1. A `PAST_DUE` admin gets 200 from `owed`, `portal` and `sync`. A member gets 403 and Stripe is not called.
2. `owed` returns only invoices of Stripe customers stored on the caller's organisation (subscription and provisioning, each once). An
   organisation id in body, query or headers changes nothing; another organisation's invoices never appear. No customer: empty list, no Stripe
   call. A Stripe failure: 502 with our own text; no Stripe message or invoice URL is logged.
3. `portal` uses the subscription's customer, else the provisioning one (CAL-101), in `ACTIVE`, `TRIAL` and `PAST_DUE`. Neither: 400.
4. `owed`, `portal` and `sync` create no charge, payment intent, invoice, checkout session or subscription.
5. A `PAST_DUE` organisation gets 402 from checkout and every `/credits` route, and Stripe is not called. So paying creates no second
   subscription (CAL-108) and no top-up can be charged, let alone twice (CAL-091).
6. A `SUSPENDED` or `CANCELED` organisation gets 402 from `owed`, `portal` and `sync` (until Q2 or Q3 says otherwise).
7. An organisation marked for deletion, in any stored status and for any role, gets 402 from `owed`, `portal`, `sync` and provisioning, with no
   Stripe or calling-service request. Its privacy routes behave as before this item.
8. `provisioning/start` and `/retry`: 402 for `PAST_DUE`, `SUSPENDED` and `CANCELED`, 403 for a member, and no request to calling-service.
9. After a signed `subscription.updated` (active) for a `PAST_DUE` organisation, its next request to a normal route is 200.
10. `sync` sets `ACTIVE` when Stripe says active, leaves `PAST_DUE` for `past_due` or `unpaid`, follows Stripe to `CANCELED` as the webhook does,
    and does nothing without a stored subscription.
11. No Stripe event and no `sync` changes a `SUSPENDED` organisation's status. A failed invoice leaves `CANCELED` unchanged.
12. Every other tenant route still answers `PAST_DUE` with 402: the existing status-gate tests in all services pass unchanged.
13. If Q1 is yes: a `PAST_DUE` admin can read privacy status, export and delete; a member gets 403; `SUSPENDED` and `CANCELED` get 402.

*Screens (manual, built frontend against a fake or test-mode API; the frontend has no test setup)*
14. For `PAST_DUE`, opening `/dashboard`, `/billing`, `/billing/dunning`, `/settings`, `/settings/data` and `/onboarding` shows the blocked
    screen, with at most one redirect and no loop, also with onboarding unfinished and after signing in again.
15. The screen matches the role and status described under "What changes". A portal failure shows a message. "Sign out" works.
16. A deleted or half-deleted organisation shows today's closed or "Deletion is not finished" screen, never the blocked screen.
17. After paying, "I've paid, check again" brings back the app without signing out.

*By a human, Stripe test mode, before go-live*
18. Fail a subscription payment, pay it through the blocked screen, and confirm access returns, one subscription exists and one payment was taken.
19. In the Stripe dashboard the customer portal is enabled with card update, invoice history and cancellation, and **no plan switching**.
    `customer.subscription.updated` is sent to our webhook.

### PR split
1. **Backend** (backend-dev one service per task, then qa): billing-service (billing-only gate, `owed`, `sync`, portal fallback, the two status
   fixes); auth-service (provisioning gate); crm-service (privacy routes, only if Q1 is yes). Criteria 1 to 13. Safe to merge alone.
2. **Frontend** (frontend-dev): the blocked screen in `(dashboard)/layout.tsx` and its server actions. Criteria 14 to 17.

The gateway needs no change: it checks the token, not the status (`api-gateway/src/middleware/tenantAuth.ts`). No new dependency.

### Out of scope

| What | Item |
|---|---|
| **Queued and scheduled calls and emails keep running for blocked organisations.** Workers check quota and deletion, not status (`campaign-service/src/workers/campaignWorker.ts:84`; no status check in `shared/src/quota`) | **New item, suggested High, before go-live** |
| Expired trials becoming `PAST_DUE`, and what they buy | CAL-076 (Q4) |
| A second checkout by an unblocked customer; two live subscriptions | CAL-108 |
| Top-up charged twice; top-up for blocked organisations | CAL-091 |
| A card changed in the portal is not used by top-up, which keeps its own (`billing.ts:290`); removing the old card there would make top-ups fail | Add to CAL-091 |
| Dunning, "Pay Now", automatic top-up, transaction list | CAL-109, CAL-111 |
| Erasing and exporting the rest of the data | CAL-121 |
| Credit tools for operators; 3-D Secure on top-ups | CAL-112 |
| Stripe subscription left running when we cancel after 14 days (`trialExpiryWorker.ts:117-126`) | New item (Q3) |
| `PAUSED_NO_CREDIT`, which nothing sets | CAL-109 |

### Compliance and security
- Organisation and Stripe customer ids come only from the token and our own rows (rule 1). Stripe key through the existing `getStripe` (rule 2).
- No DNC, consent, call-window, quota, spend-cap or signature check is removed. Nothing here starts a call, email or search.
- The billing-only gate is a separate middleware used by three routes; the default gate stays as strict as today.
- Invoice URLs open a payment page without a login: return them only to admins, never log them.
- A failed or slow Stripe request must not crash the service or look like "nothing owed".

### Open questions for Kavinda

| # | Question | Recommendation | What the build does until answered |
|---|---|---|---|
| Q1 | May an overdue admin export and delete the organisation? (L8, legal.) Deletion cancels the subscription; does an unpaid invoice stay owed? | Yes to both actions, and keep the invoice owed **[assumed:** cancelling at Stripe leaves open invoices open**]** | Stays refused; the screen says to email us |
| Q2 | `SUSPENDED` (anomaly check or operator; later payment disputes): may they pay, use the portal or export? | No payment and no portal: it isn't a debt, and they can't pay their way out. Export by email request; no self-service deletion, which could destroy evidence | Contact us only |
| Q3 | `CANCELED`: may they see what is owed, pay and export? Paying restores access **and the subscription goes on charging**. A cancellation by our 14-day job doesn't cancel at Stripe, so Stripe may still be retrying or billing | Yes to owed, pay, portal and export, not to a new subscription. Separately, decide whether the 14-day job should also cancel at Stripe (I recommend yes) | As today: closed screen with our address |
| Q4 | Expired trial: what does the customer buy to get back? A top-up doesn't change status, and no page starts a subscription (money, pricing) | Decide in CAL-076, before trials are made to expire. It needs a purchase path that this item doesn't build | "Nothing to pay, contact us"; an operator restores access |
| Q5 | Approve letting overdue customers pay on Stripe's page? A paid invoice renews a subscription that keeps charging | Yes | Build and review, don't merge |

## Log
- 2026-12-25 product-owner: spec written from the code in this worktree; nothing run. Technical plan to be added by the architect below.
