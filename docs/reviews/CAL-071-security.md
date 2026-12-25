# CAL-071 with CAL-101 — security review

Branch `cal-071-blocked-screen` (fb06d63) vs `origin/main` (ee81a99). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-071-overdue-can-pay.md`.

**Verdict, backend:** PASS WITH NOTES
**Verdict, frontend:** PASS WITH NOTES

I found no way for anyone but an admin of the overdue organisation to get in, no way to another customer's invoices, and nothing here that starts a charge or buys a number.
Findings 1 and 2 are Medium. They don't block the merge but should be settled before go-live. Findings 3 to 6 are Low. Finding 7 is older and High: we never email a customer whose payment failed.
**This review is not approval of the feature.** The plan's Q5 is still open, so nothing may be merged until Kavinda answers it. No off-limits file is changed, and there is no migration or new dependency.

## Verified by running
All in copies outside the worktree, with fake keys and a fake Stripe or API on this machine.

| Check | Result |
|---|---|
| Tests of billing-service, auth-service and the root | 588, 196 and 1,068 pass |
| `stripe-events.check.mjs` on a Postgres I started and removed | 25 of 25 pass, including the 9 new lock cases. The tables came from the schema, not the migrations, because pgvector isn't installed here |
| Unverified email, on `owed`, `portal` and `sync` | Same answers as a verified one: overdue admin 200, member 403, suspended or cancelled 402 |
| Forged role, wrong secret, `alg: none`, expired token | 401 each |
| Built frontend, all 48 dashboard pages, overdue and suspended, admin and member | Always the blocked screen. Only the overdue admin's page holds a payment link |
| Both server actions: member, suspended, dead session, 429, 5xx, another website as origin | Own text each time. A dead session loses its cookie and goes to login. The other website is refused |
| Merged with `origin/main` at ff74f66, which now contains CAL-124 | No conflict. Tests of billing, auth, calling, campaign, notification, crm and the root pass |
| Ten changes that break the code | 4 caught, 6 not: finding 5 |

## Answers to the questions
**1. Gates.** They do what the plan's table says. Marked for deletion is always 402, and revoked tokens are 401. The billing gate is on three routes and the auth gate on two, and a test fails if either is used elsewhere. An overdue organisation reaches no new route that spends.
Neither gate asks for a verified email, as before. That opens nothing: the user is still an admin of their own organisation.

**2. Tenant isolation.** The Stripe customer always comes from the caller's own rows. `Subscription.stripeCustomerId` is unique. `TenantProvisioning.stripeCustomerId` isn't, and two organisations with the same one see the same invoices (*run*), but our code creates a new customer for each, so only a manual edit could cause it.
After a subscription ends, its customer id still opens that organisation's own portal and invoices, which is right. A customer replaced by a later checkout is no longer read: finding 8.

**3. Charges.** `owed` and `sync` only read from Stripe, and `portal` only creates a portal session. What the portal then allows is set at Stripe: finding 4.

**4. Invoice links.** Only an overdue or active admin gets them. The API sends `no-store`, and the page is `private, no-cache, no-store` (*run*). They were in none of the frontend's logs (*run*), our log lines leave them out, and Sentry gets only a fixed list of fields (*read*).
The page accepts any `https://` address and refuses `http:` and `javascript:` (*run*). The address can only come from Stripe's answer to our key, so I don't count this as a finding. Allowing only Stripe's host would be a cheap extra.

**5. Status rules.** They hold for every event and for `sync`, also when a suspension is saved at the same moment (*run on Postgres*). A suspended customer who pays stays suspended, and only our copy of the subscription follows Stripe.
The 14-day job is not affected: `sync` doesn't write to an organisation that stays overdue, and each failed retry still restarts the count, as before. The job can still close a customer who has just paid; CAL-125 and CAL-076 have that.
`ensureMeteredItems` for a suspended organisation does no harm by itself, because adding an item charges nothing. It does mean that number rental goes on being billed while they are suspended, which belongs to finding 1.

**6. Phone numbers.** Alone, this change stops a purchase only for `SUSPENDED`, and only on the Stripe paths. If the organisation becomes `CANCELED` or `PAST_DUE` between our status write and the purchase, a number is still requested (*run*).
An operator's retry and jobs already queued aren't checked either. CAL-124 closes all of these in `numberProvisioner.ts:143`, and it is now on `main`. Releasing a number is unchanged.

**7. Rate limiter.** A faithful copy: per organisation, after the gate, so members can't use it up. It counts per process, and production runs one. `/portal` has no limit of its own (100 requests in a row passed, *run*); the gateway's 120 a minute per user applies. That is enough.

**8. Frontend.** Pages behind the screen still run and their output is sent to the browser, hidden (*run*). It holds only the API's 402 text, and they only read. Members see "ask an admin", and suspended users see no word about payment. See finding 6.

**9. CAL-124.** It was merged while I was reviewing. Nothing in billing-service or auth-service uses its new checks, so paying isn't blocked. The status becomes `ACTIVE` before the number is requested, so a customer who pays still gets one. Campaigns stay paused until the customer restarts them.

## Findings from this change
**1. Medium (money, needs a decision): a suspended customer goes on being charged and can't stop it.** `services/billing-service/src/lib/subscriptionSync.ts:141-156`. Until now the next renewal lifted a suspension. Now it stays, which is right, but the subscription keeps renewing at Stripe while the app and the portal are closed to them.
*Example:* the anomaly check suspends a customer by mistake on the 1st, and their card is charged on the 5th for an app they can't open.
Entry: "Decide whether suspending a customer also pauses their Stripe subscription and number rental, and tell operators. Before go-live. needs-approval: yes, money. product-owner → backend-dev."

**2. Medium: lifting a suspension can give free access.** `services/platform-service/src/routes/risk.ts:69-87`. "Unsuspend" puts back the status from before the suspension, or `ACTIVE`. Events that arrive during a suspension no longer change the organisation, so a subscription cancelled meanwhile isn't noticed.
*Run:* with a cancelled subscription, unsuspend answers 200 and sets `ACTIVE`. Stripe sends no further event, so nothing corrects it. The plan leaves this to the operator, but the tool shows no warning.
Fix: work out the status from the stored subscription, and show it to the operator. The same applies to `PATCH /:id/status` in `organizations.ts`. It can be its own item, before go-live.

**3. Low: "I've paid, check again" can restore access without payment.** `services/billing-service/src/routes/billing.ts:202` with `:657-660`. A failed invoice that belongs to no subscription, such as one an operator writes at Stripe, makes the customer overdue. `sync` looks only at the subscription.
*Run:* with an active subscription, `sync` set `ACTIVE` while the invoice was still unpaid. The same goes for a customer whom an operator set to `PAST_DUE` by hand. Our code creates no such invoices today, and any later subscription event had the same effect before.
Fix: ignore invoices without a subscription in `handlePaymentFailed`, or let `sync` lift only when no overdue invoice is left.

**4. Low: nothing in our code limits what the portal allows.** `services/billing-service/src/services/stripe.ts:246`. The session names no `configuration`, so Stripe's account default applies. If plan switching is on there, an overdue customer can change plan and be charged. The plan's criterion 19 is a one-time check by hand.
Fix: pass a portal configuration id from the environment, and add its settings to the go-live list.

**5. Low: six of my ten changes passed all tests.** The other four, including `sync` lifting a cancelled organisation, were caught.

| Change that no test noticed | Matters? |
|---|---|
| Limits counted per user instead of per organisation | Yes, a little |
| Uncollectible invoices lose their "Pay" link | Yes: the customer can't pay them |
| The billing gate asks for a verified email | Yes: it could lock out a paying customer |
| A failed payment ignores the deletion mark inside its write | A little: an earlier check covers all but a race |
| A suspended organisation's onboarding step isn't written after a checkout | No |
| A failed invoice list passes on Stripe's error | No: the route logs only safe fields |

The frontend has no automated tests at all. Fix: one test each for the first four.

**6. Low: the blocked screen disappears when settings doesn't answer.** `frontend/src/app/actions/billing-status.ts:143`. *Run:* with a 429 or 500 from `/settings`, an overdue customer gets the normal dashboard with errors and "Add credits".
Nothing opens up, because the API still refuses. But each blocked page makes about 7 to 9 API requests of the 120 a minute, so reloading some 15 times in a minute is enough. Fix: when settings fails, fall back to `/me/status`, after the deletion check.

## Older findings, with suggested backlog entries
**7. High (before go-live): a customer whose payment fails gets no email from us.** `services/billing-service/src/routes/billing.ts:702` asks for the template `paymentFailed`, which notification-service doesn't have (`routes/send.ts:14-60`). *Run:* it answers 400 "unknown template", and we only log that.
The customer finds out when they next sign in, and after 14 days the account is closed. The anomaly check's `org_suspended_anomaly` (`platform-service/src/risk/anomalyWorker.ts:69`) is missing too (*read*). The tests replace notification-service with a stand-in, so they don't notice.
Entry: "Add the missing `paymentFailed` and `org_suspended_anomaly` emails, and a test that every template a service asks for exists. The first must not tell a suspended customer to pay. needs-approval: yes, new emails. bug, backend-dev."

**8. Low: invoices of a replaced Stripe customer are lost from view.** `services/billing-service/src/lib/subscriptionSync.ts:132`. When a second checkout creates a new Stripe customer, the first one's id is overwritten.
*Run:* `owed` then lists none of the old customer's unpaid invoices, and its failed payments are ignored. It needs two checkouts opened before the first is paid.
Add to CAL-108: "keep one Stripe customer per organisation, shared by checkout and top-up".

Already in the backlog: no Stripe cancellation after 14 days (CAL-125), the 14-day job's race (CAL-076, CAL-125), a card changed in the portal not used by top-ups (CAL-091), several numbers bought for one checkout (CAL-118).

## Not checked
- Anything at Stripe: whether paying makes the subscription `active`, with one or two unpaid invoices, whether an uncollectible invoice can be paid on its page, and the portal's settings. Criteria 18 and 19 cover these.
- The buttons in a real browser. I called the server actions directly.
- The backend's own Sentry and trace output. I read the filters.
- The Postgres check on the merged code. I ran it on this branch only.

I edited no code in the worktree: `git status` shows the same generated Prisma files as before I started, plus this review.

## Summary for the human
The change is safe: only an admin of an overdue organisation gets in, sees only their own invoices, and pays on Stripe's page. It also fits with CAL-124, which is now on `main`. Merging still needs your yes to let overdue customers pay (Q5).
Before go-live, three things need attention. Customers we suspend keep being charged, which is your decision. Lifting a suspension can give free access if the subscription ended meanwhile. And the email that should tell customers a payment failed has never worked, so they would only find out when they sign in.

## After the review (main session)
- **Finding 5: fixed.** Four tests added: the limits are shared by an organisation's admins, an uncollectible invoice keeps its Pay link, an unverified email doesn't lock out an overdue admin, and a deletion mark between the two writes of a failed payment is respected.
- **Findings 1, 2 and 7:** CAL-141, CAL-142 and CAL-143, all before go-live. **Findings 3, 4 and 6:** CAL-144. **Finding 8:** noted on CAL-108.
- `main` (with CAL-124) is merged in.
