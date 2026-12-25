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

## Technical plan

Read from the code and from the installed Stripe package (17.7.0) in this worktree. No test, service or Stripe request was run.
Built for the "until answered" column of the open questions. **No migration, no new dependency, no change to `shared/src/**`, the gateway or the bundles.**

### Approach
A second gate next to the default one admits overdue admins to three billing routes, in the way `authenticatePrivacy` does for deletions
(`crm-service/src/middleware/requireAuth.ts:36-65`). `owed` reads open and uncollectible invoices from Stripe. `sync` calls the existing `syncSubscription`.
The status fixes only add conditions to updates that are already single conditional writes. The blocked screen reuses the frame of `ClosedScreen`, which already takes children.

### 1. Billing-only gate (`billing-service/src/middleware/requireAuth.ts`)
Both gates come from one factory. `authenticate` keeps its answers exactly.

| Session | `authenticate` | `authenticateBilling` (new) |
|---|---|---|
| `ACTIVE`, `TRIAL`, `PAUSED_NO_CREDIT` | passes | passes |
| `PAST_DUE`, role `ADMIN`, not marked for deletion | 402 | passes |
| `PAST_DUE`, another role | 402 | 403 |
| `SUSPENDED`, `CANCELED` | 402 | 402 |
| Marked for deletion, any stored status, any role | 402 | 402 |

- A marked organisation arrives as `CANCELED`, so it never reaches the `PAST_DUE` rule. The gate also checks `deletionRequested`, so that a later Q3 change can't admit it.
- The admin rule is inside the gate, and the routes keep `requireRole("ADMIN")` for members of other organisations. A member's request reaches neither the database again nor Stripe.
- Export it as a plain `(req, res, next)` function: `tests/tenant-auth-guard.test.ts` finds and tests middlewares by that shape.
- Used by `GET /owed`, `POST /portal` and `POST /sync` only. A source scan in the guard test keeps it that way.

### 2. `GET /api/billing/owed`
Order: gate, admin role, limit of 30 a minute per organisation, handler.
1. Read `Subscription.stripeCustomerId` and `TenantProvisioning.stripeCustomerId` by the token's organisation. Drop empty ones and duplicates. None left: empty list, no Stripe request.
2. For each customer, one `invoices.list({ customer, status, limit: 100 })` for `open` and one for `uncollectible`, because Stripe filters on one status at a time. At most four requests, at once.
3. Drop invoices with `amount_remaining` 0. Oldest first.

- **New function** `listUnpaidInvoices(customerId)` in `services/stripe.ts`, with `ensureStripe`, `timeVendorCall` and `failedStripeRequest`, which logs no Stripe text.
- **Timeout** 5 seconds with one retry, so the answer comes within about 11 seconds and before the frontend's 15.
- **Paging:** the first 100 per status, and `hasMore: true` if Stripe has more. No loop. The screen then points to the portal.
- **Failure:** if any request fails, 502 `{ "error": "BILLING_PROVIDER_UNAVAILABLE" }`, never a partial list. That includes "no such customer": with a wrong key it would otherwise look like "nothing owed".
- `listOpenSubscriptionIds` is not used: it lists subscriptions, has no timeout, and returns an empty list for a missing customer, which is wrong here.
- `Cache-Control: no-store`. Nothing from the invoices is logged.

```json
{ "invoices": [{ "id": "in_1", "number": "A-1", "status": "open", "amountRemaining": 4900, "currency": "usd",
    "createdAt": "2026-12-01T00:00:00.000Z", "dueAt": null, "payUrl": "https://…" }], "hasMore": false }
```
`amountRemaining` is in the currency's smallest unit. `payUrl` can be null; the screen then asks the customer to email us.

### 3. `POST /api/billing/sync`
Order: gate, admin role, limit of 6 a minute per organisation, handler.
1. Read the stored `stripeSubscriptionId` and the current status. No id: 200 `{ "synced": false, "orgStatus": … }`, no Stripe request.
2. `syncSubscription(organizationId, id, "none")`. With `"none"`, "active" lifts only `TRIAL` and `PAST_DUE`.
3. Read the status again and answer `{ "synced": true, "orgStatus": … }`. If it changed, write one tenant audit row, `billing.sync`, with both statuses.
4. Any error, including "did not settle": log `stripeErrorForLog` only and answer 502.

- It must not call `ensureMeteredItems` (adds items to a subscription), `triggerProvisionNumber` (buys a number) or `triggerReleaseNumber`. The webhook does those.
- **With a webhook at the same moment:** both read Stripe, write conditionally and read again, repeating if it changed (`subscriptionSync.ts:54-75`), so both end on Stripe's state.
  `sync` takes no claim on an event, so the webhook still runs in full. A failed-payment event that writes after `sync` looks at the invoice again and repairs it (`billing.ts:590-595`).
- `sync` on an organisation that stays `PAST_DUE` doesn't touch its row, so it can't extend the 14 days.
- **Limiter:** billing-service has none. Copy the in-memory `auth-service/src/lib/rateLimit.ts` to `billing-service/src/lib/rateLimit.ts`. It counts per process, and production runs one.

### 4. Portal (CAL-101)
`Subscription.stripeCustomerId`, else `TenantProvisioning.stripeCustomerId`, else 400 as today. Query the second only when the first is missing. The return address stays `/billing`.
A Stripe failure stays 500 with our own text (`vendorErrorText.test.ts:157-181`).

### 5. Status fixes

| Write | Today | New condition |
|---|---|---|
| `subscriptionSync.ts:138-143`, to `ACTIVE` from a checkout or an active event | any status | not `SUSPENDED` |
| `subscriptionSync.ts:150-151`, to `CANCELED` | any status | not `SUSPENDED` |
| `billing.ts:582-585`, failed payment to `PAST_DUE` | any status | not `SUSPENDED`, not `CANCELED` |

- **Race:** put the status in the `where` of the same `updateMany`, never read it first. Postgres checks the condition again after waiting for a row lock, so a suspension saved meanwhile wins.
  `save()` already relies on this for the stored subscription, and CI proves it on real Postgres ("a switch to another subscription during a write isn't undone").
- **Use `notIn`, not a list of allowed statuses.** Today each failed retry writes `PAST_DUE` again, which moves `updatedAt` and restarts the 14 days of `trialExpiryWorker.ts:108-111`.
  Leaving `PAST_DUE` out would close customers while Stripe is still retrying.
- The `Subscription` row still follows Stripe in every case. The onboarding step after a checkout is written as today.
- **Don't buy a number for a suspended organisation.** Today an "active" event reactivates it and then buys one. After the fix it would stay suspended and still get one.
  Add `status` to the two reads before buying (`billing.ts:432-435` and in `triggerProvisionNumber`) and stop if it is `SUSPENDED`. Releasing a number is unchanged.
- The payment-failed email is still sent as today, also to a suspended or cancelled organisation.
- An operator who lifts a suspension must check the subscription, because events that arrived meanwhile did not change the organisation.

### 6. auth-service
New `requireAuthNotBlocked` in `middleware/requireAuth.ts`, for `provisioning/start` and `/retry` only: 402 with `status` for `PAST_DUE`, `SUSPENDED`, `CANCELED` and marked organisations, then 403 unless `ADMIN`.
It runs before the retry limiter. Like today, it has no email-verified rule.

**Who calls these routes:** only onboarding. `PaymentStep.tsx:126` calls start after the top-up, and `ProvisioningStep.tsx:130` calls retry. Operators use platform-service, which calls calling-service directly.

**Onboarding still works:** registration creates an `ADMIN` in a `TRIAL` organisation (`auth.ts:103-118`), which passes. A member can't reach start in the wizard, since card and top-up are already admin-only.
A member who presses "Try again" now gets a 403 message. Start still answers 400 after paying because of CAL-107; this item doesn't change that.

### 7. Frontend
**Layout.** Only when settings gave no onboarding step, as today:
1. `getDeletionState()`: "unfinished" and "closed" return their screens first, unchanged.
2. New `getBlockedStatus()`: reads `GET /settings` and returns `PAST_DUE` or `SUSPENDED` from a 402 body, else null. If set, return the blocked screen instead of the page.

Don't use `/me/status` for this: it returns the stored status, so a half-deleted organisation would look `PAST_DUE`. Settings reports it as `CANCELED`.
If settings can't be reached at all, the page renders as today.

**No loop:** the blocked screen is rendered, not redirected to. `/onboarding` needs no change: settings answers 402, it redirects once to `/dashboard`, and the layout shows the screen.
Once settings answers 200 again, an unfinished onboarding opens as usual.

**Screen.** `(dashboard)/blocked-screen.tsx` (server) inside `ClosedScreen`, which brings the logo and "Sign out". Our address is always visible.
The part that waits for `owed` sits in `Suspense`, so a slow Stripe never hides those.

| `owed` answers | Shown |
|---|---|
| 200 with invoices | Amount, date and "Pay" for each (new tab, `rel="noopener noreferrer"`), portal button, "I've paid, check again" |
| 200, none | "We found no unpaid invoice", contact us, portal button, "check again" |
| 403 | "Ask an admin of your organisation" |
| Anything else | "We couldn't check what you owe", portal button, "check again" |

`SUSPENDED` shows its own text and doesn't call `owed`. `(dashboard)/blocked-actions.tsx` (client) holds the two buttons.
"Check again" calls `syncBilling()` and then `router.refresh()`, which renders the layout again. If the status is still `PAST_DUE` it says that Stripe hasn't confirmed the payment yet.

**Server Actions** in `actions/billing-status.ts`: `getBlockedStatus`, `getOwed`, `syncBilling`. `openBillingPortal` gets a `try/catch`, because it throws on a network error today, and our own text.
The buttons use this action and not the `/billing/portal` form, whose error goes into a page address that a layout can't read.

**Also:** delete `billing-status-banner.tsx`, which no status can reach any more. Correct the portal error on `/billing`, which says a subscription is needed.
As with the closed screen, a tab that is already open shows the blocked screen only after a full page load.

### Tests

| Criteria | File | Cases |
|---|---|---|
| 1, 2, 3, 4, 5, 6, 7, 9, 10 | `billing-service/src/__tests__/overduePay.test.ts` (new) | Real app, session check and database fake; fake Stripe server as in `orgDeletion.test.ts` that records every request. All statuses × roles × marked or not. **Cross-tenant:** B's admin names A in body, query and headers and gets only B's invoices. Same customer stored twice: listed once. Second list fails, times out or says "no such customer": 502. `hasMore`. No invoice URL or Stripe text in logs. The only write sent to Stripe is the portal session. `sync` for each Stripe status, without a subscription, twice at once, and together with a webhook; no number call and no metered item. Limits answer 429 |
| 2 | `stripeReads.test.ts` (add) | `owed` uses its timeout and one retry |
| 11 | `stripeEvents.test.ts`, `subscriptionSync.test.ts` (change) | Below. Also: failed payment on `PAST_DUE` still writes the row; a suspended organisation buys no number |
| 11 | `tests/integration/stripe-events.check.mjs` (add, real Postgres) | A suspension not yet saved while an active event, a cancellation and a failed payment wait for the row: stays `SUSPENDED`. The same with `CANCELED` and a failed payment |
| 7, 8 | `auth-service/src/__tests__/provisioningGate.test.ts` (new) | Both routes: every status × role × marked. `TRIAL` and `ACTIVE` admin: one request to calling-service. Refused: none |
| 6, 7, 12 | `tests/tenant-auth-guard.test.ts` (add) | Which exported gates admit `PAST_DUE`, listed by name; the two new gates are used only in `billing.ts` and `me.ts` |
| 13 | Only with Q1 | |
| 14 to 17 | Manual, frontend-dev and then qa | Built frontend against a fake API, for each status and role |

**Existing tests that change:**
- `billing-service/.../tokenRevocation.test.ts`: uses `/portal` as its example of a route that refuses `PAST_DUE`. Move that one case to `GET /credits`. Criterion 12 holds for all other files.
- `stripeEvents.test.ts`: the `SUSPENDED` column of the matrix, with no number bought; "open invoice, as before" for `SUSPENDED` and `CANCELED`; the "KNOWN GAP" case becomes a normal test.
- `subscriptionSync.test.ts`: the row marked "as before: CAL-111".

Test files under a service's `src` load anything outside it with `vi.importActual`. The limiter keeps counts between tests, so give each test its own organisation id.
**CI:** no workflow change. Unit tests and the Postgres check already run.

### Tasks and order

| # | Owner | Task | May touch |
|---|---|---|---|
| 1 | backend-dev | Sections 1 to 5 | `services/billing-service/src/{middleware/requireAuth,lib/rateLimit,lib/subscriptionSync,services/stripe,routes/billing}.ts` |
| 2 | backend-dev | Section 6 | `services/auth-service/src/{middleware/requireAuth,routes/me}.ts` |
| 3 | qa | Tests | `services/{billing,auth}-service/src/__tests__/**`, `tests/**` |
| 4 | frontend-dev | Section 7 | `frontend/src/app/(dashboard)/{layout,blocked-screen,blocked-actions,billing/page}.tsx`, `frontend/src/app/actions/billing-status.ts`, `frontend/src/components/billing-status-banner.tsx` |
| 5 | qa | Criteria 14 to 17 | nothing |
| 6 | security-reviewer | Both PRs | `docs/reviews/**` |

1, 2 and 4 can run in parallel, since the answers are fixed above. Then 3, 5, 6. PR 1 is tasks 1 to 3, PR 2 is task 4 and goes in after PR 1.
**Neither PR is merged before Q5 is approved.** db-migration and devops: nothing.

### If the recommended answers are given

| # | Added |
|---|---|
| Q1 yes | **crm-service:** `authenticatePrivacy` also admits `PAST_DUE`, so an admin passes and a member gets 403 from the existing role check. No route change. **Frontend:** `DataView` inside the blocked screen, with the name from `/privacy/status`; `DataView`'s text says that unpaid invoices stay owed. **Tests:** criterion 13; the `PAST_DUE` cases in crm's `privacyDeletion.test.ts` and `tokenRevocation.test.ts` change |
| Q2 as recommended | Nothing |
| Q3 yes | **billing-service:** `owed` and `portal` also admit an admin of a `CANCELED` organisation that is **not** marked; `sync` stays closed. **crm-service:** the same for `/status` and `/export`, not `/delete`. **Frontend:** the invoice list and export on the closed screen. **Tests:** marked and unmarked `CANCELED` apart, on every route. The 14-day job is a separate item; see the conflict below |
| Q4 | Nothing here; decided in CAL-076 |
| Q5 yes | Nothing; the PRs may be merged |

**Q3 contradicts itself.** If the 14-day job also cancels at Stripe, paying the old invoice no longer brings access back, because a cancelled subscription can't become active again. The customer would need a new
subscription, which Q3 excludes. Decide both together.

### Stripe assumptions

| Assumption | Installed types | A person must test |
|---|---|---|
| An open invoice can be paid on `hosted_invoice_url` | Yes: "allows customers to view and pay an invoice", null before it is finalised (`Invoices.d.ts:282`) | Card authentication |
| An uncollectible invoice can be paid there too | Not stated | **Yes** |
| Paying makes the subscription `active` and sends `customer.subscription.updated` | Not stated for `past_due` or `unpaid` | **Yes**, with one and with two unpaid invoices |
| Cancelling leaves open invoices open (Q1) | Supported: only automatic collection stops (`SubscriptionsResource.d.ts:1991`) | Yes, if Q1 is yes |
| What happens when retries run out | `canceled` or `unpaid`, "depending on your subscriptions settings" (`Subscriptions.d.ts:218`) | **Check the setting.** With "cancel", the customer lands on the closed screen and can't pay their way back |
| The fields used exist in our pinned API version, 2024-06-20 | The types describe 2025-02-24 | Covered by criterion 18 |

### Cross-cutting checks

| Check | Applies |
|---|---|
| Tenant scoping | Organisation from the token; customer ids from its own rows |
| `getSecret()` | Unchanged, through `getStripe` |
| Quota and spend cap | Not applicable: no metered cost. Unchanged elsewhere |
| DNC and consent | Not applicable |
| Webhook signatures and claims | Unchanged |
| Audit log | `billing.sync` when the status changes |

### Risks and rollback
- **Wrong gate on a route** would let blocked organisations spend. The guard test lists the users of both new gates.
- **Suspended organisations drift from Stripe** until an operator lifts them (section 5).
- **Stripe slow or down:** the screen says so; the rest of the app doesn't depend on it.
- **PR 1 without PR 2:** today's banner button starts to work for overdue admins. Nothing else changes for them.
- **Rollback:** revert the PRs, frontend first. No stored data changes shape. Reverting the backend also brings back both status bugs.

### Found on the way, not in this item
- `PATCH /api/me/business-profile` is open to every role and blocked status (`auth-service/src/routes/me.ts:195-219`). The table above implies 402. It costs nothing, so it stays; suggest a small item.
- `trialExpiryWorker.ts:115-126` lists overdue organisations and then cancels each one without checking again, so a payment that arrives in between is overwritten. Fix it with the 14-day item (Q3).
- The dunning worker sets a status without a condition (`dunningWorker.ts:125-129`). It never runs today; CAL-109 and CAL-111 must apply the `SUSPENDED` rule before it does.

## Log
- 2026-12-25 product-owner: spec written from the code in this worktree; nothing run. Technical plan to be added by the architect below.
- 2026-12-25 architect: technical plan added, for the "until answered" column. Read from the code and the installed Stripe types; nothing run. Q3 needs a joint decision with the 14-day job.
- 2026-12-25 Kavinda approved Q5 and merging both PRs (D-013)
