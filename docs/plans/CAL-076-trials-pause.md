# CAL-076 — A free trial pauses after 14 days and costs Callora at most $10

needs-approval: done for the main rule (D-029: pause after 14 days, at most $10 in total; D-028: 25 calls, 50 leads); three questions
in section 9 · type: bug, money · owner: backend-dev, frontend-dev, qa · also does the trial part of CAL-261 · migration: none

Everything marked with a file and line was read in this worktree. Nothing was run. Vendor prices marked **[check]** come from general
knowledge, not from the repo or a price list read today.

## 1. What must be true afterwards

1. A trial that is over and has no paid plan is paused by the next daily run (09:00 UTC, so up to 24 hours late). It is never closed for it.
2. Someone who pays before, during or after that run ends up open, also if Stripe's event is late or never comes.
3. A paused admin sees that the trial has ended, chooses a plan and pays. The account then opens by itself.
4. An operator who sets an organisation back to `TRIAL` gives it a number of days, and the next run respects them.
5. A trial has 25 real calls and 50 leads in its whole life, whatever the calendar month, and costs at most $10 in vendor costs.
6. Paying customers' limits, caps, reservations and call lengths don't change.
7. No new email.

## 2. What the code does today

| Point | Finding |
|---|---|
| Expiry | `trialExpiryWorker.ts:140` skips `TRIALING`, which is what sign-up stores (`auth-service/src/routes/auth.ts:151`). Confirmed: no trial ends |
| Closing | `trialExpiryWorker.ts:155-180` closes every `PAST_DUE` organisation after 14 days. A paused trial would be closed too |
| Paying | `POST /checkout` uses `authenticate`, which refuses `PAST_DUE` (`billing.ts:104-107`). `POST /sync` does nothing without a stored Stripe id (`billing.ts:306`), which is exactly the case after a lost first event |
| **Choosing a plan** | **No page offers it.** `/billing` shows `PlanControls` only to someone who has a subscription (`billing/page.tsx:98`). `startCheckout` and `/billing/upgrade` have no caller. The banner and the reminder emails lead to a page without a plan to choose. This must be fixed first |
| Opening | `subscriptionSync.ts:209-214` opens `TRIAL` and `PAST_DUE` when the subscription is active. That is enough once the event or a sync arrives |
| Stripe trials | Stored as `TRIALING` **with** `stripeSubscriptionId`. Ours never has one. That is the difference to test for |
| Operator | `orgStatus.ts:51` can set `TRIAL` but leaves `trialEndsAt`, so the next run would undo it |
| Blocked screen | Says "Your payment is overdue" and lists invoices |
| Call limit | `trialCap.ts` allows 20, from an environment variable, and counts practice calls and `CallLog` rows |
| Spend cap | Resets each day and month; $100 and $1,000 by default |
| Call length | Callora sends Vapi no maximum (`vapiClient.ts`, `createCall`). Vapi's own is 600 seconds (`callClaim.ts:256`) |

## 3. Approach

**Pausing.** A paused trial is `Organization.status = PAST_DUE` while its subscription still has no paid plan: `TRIALING` without a
Stripe id, or `INCOMPLETE`. A customer who really owes money has subscription status `PAST_DUE`, so the two can't be confused, and no new status
or column is needed. `PAST_DUE` already stops everything through `isOrgBlocked`. Before pausing, the job asks billing-service whether
Stripe has a payment, as it does before closing (D-025). The closing step leaves paused trials out.

**Money.** Two limits per trial, each for its whole life, that together stay under $10:

- **Calls:** 25, at most 2 minutes each. Counted from `UsageRecord.callsMade`, summed over all months.
- **Everything else:** $1.50, in the existing `SpendCap` row, whose monthly counter simply isn't reset while the organisation is a trial.

They are constants in code, not `Plan` columns or environment variables: a limit that can be changed by a setting can't promise $10. Calls don't
draw on the $1.50, so searches can't use up the calls. This is simpler than one shared $10 budget, which would need refunds for every call
that Vapi refuses.

### One definition, in `shared`

New file `shared/src/quota/trial.ts`, exported from `quota/index.ts`. **It affects every service**, but only adds exports.

```ts
export const TRIAL = { calls: 25, leads: 50, callSeconds: 120, callCents: 30, otherCents: 150 } as const;
/** No plan was ever paid for with this subscription. A trial at Stripe has an id. */
neverPaid(sub: { status; stripeSubscriptionId }): boolean   // INCOMPLETE, or TRIALING without an id
NEVER_PAID                                                  // the same as a Prisma `where` on Subscription
trialEnded(org: { status }, sub): boolean                   // PAST_DUE and neverPaid
onTrialMoney(org: { status }, sub): boolean                 // TRIAL, or PAST_DUE/SUSPENDED and neverPaid
trialUsage(db, organizationId): Promise<{ calls; leads }>   // sums over all UsageRecord rows
```

`onTrialMoney` also covers a paused trial, because some work after a call goes on while blocked (qualifying a call that took place). Otherwise
the counter would be reset in the next month. An organisation in `ACTIVE` is never on trial money, whatever its subscription says: that is how an
operator gives someone free access today.

Architect's sign-off for `shared/src/**` outside prisma: yes, for this file, `assertWithinQuota` and the `action` option of `reserveSpend`.

## 4. Pausing in detail

### The daily job (campaign-service)

1. **Reminders** at 7 days and 1 day stay as they are, but only for organisations in `TRIAL` with `neverPaid`. Today a suspended trial or a
   Stripe trial would get one too. An extended trial gets them again before its new end.
2. **Ended trials:** organisation `TRIAL`, `trialEndsAt < now`, not being deleted, subscription not `ACTIVE` and no Stripe trial.
   - `neverPaid`: ask billing (below). `unpaid` → pause. `paid` or `paying` → leave. An error → report it and try again tomorrow. The trial's
     money limits hold meanwhile, so a failed check costs at most what is left of the $10.
   - Others (a cancelled customer whom an operator gave a trial): as today, `PAST_DUE` without asking.
3. **Paused trials that may have paid:** `PAST_DUE`, `neverPaid`, with a stored Stripe customer. Ask billing again; it opens the account if there
   is a payment. This repairs a lost event even if the customer never comes back to the page.
4. **Closing after 14 days:** add `NOT: { subscription: NEVER_PAID }` to the list. Billing's own check (`overdue.ts`, `readOverdue`) gets the same
   rule, so that a wrong request can't close a paused trial either.

**The pause is one transaction**, in the lock order of `subscriptionSync.save` and `changeOrgStatus` (subscription first):

```ts
const { count } = await tx.subscription.updateMany({
  where: { organizationId, trialEndsAt: { lt: now }, ...NEVER_PAID },
  data: { updatedAt: now },          // takes the row; changes nothing else
});
if (!count) throw changed;           // extended, or paid
const org = await tx.organization.updateMany({
  where: { id: organizationId, status: "TRIAL", gdprDeletedAt: null }, data: { status: "PAST_DUE" },
});
if (!org.count) throw changed;
await tx.auditLog.create(...)        // ORG_STATUS_PAST_DUE, reason trial_expired, in the same transaction
```

### Asking about a payment (billing-service)

New `services/trialPayment.ts`, `findTrialPayment(organizationId)` → `paid` | `paying` | `unpaid` | `not_trial`:

- `not_trial` unless `TRIAL` or `PAST_DUE`, `neverPaid`, and not being deleted. The organisation's own rows give the customer ids (subscription
  and `TenantProvisioning`), never the request.
- No customer id → `unpaid` without asking Stripe. Most trials end here.
- Else reuse `subscriptionsOf` from `overdue.ts` (export it). `active` or `trialing` → `syncSubscription(org, sub.id, "checkout", customer)`, then
  `paid`. `"checkout"` is right: this is a completed checkout whose event is missing, and it also opens a trial at Stripe. `incomplete` →
  `paying`. Errors are thrown.
- If it changed something, one audit row `billing.trial.payment_found`.

Used by `POST /internal/trial/payment` (for the job; same token rule as the other `/internal` routes) and by `POST /sync` when no Stripe id is
stored. It buys no phone number, like `/sync` today.

### Races

| When the payment comes | What happens |
|---|---|
| Before the list is read | Status is `ACTIVE`: not in the list |
| After the list, before billing asks | Stripe says `active`: `paid`, opened, not paused |
| Between billing's answer and the pause | The event writes subscription and organisation in one transaction. The pause waits for the row, then finds a Stripe id and changes nothing |
| At the same moment, pause first | The event waits for the row, then turns `PAST_DUE` into `ACTIVE` |
| After the pause | The event opens the account |
| Event late or lost | The page checks by itself after returning from Stripe; the button does it too; the daily job does it for the others |
| Event delivered twice, or together with a sync | `syncSubscription` already compares before it writes |

### Paying from the paused screen

- `POST /checkout` and `GET /plan` move to `authenticateBilling`. For `PAST_DUE` the handler lets only `trialEnded` through and otherwise answers the
  same 402 as today. So an overdue customer still can't start a second subscription. Update the comment on `authenticateBilling`: checkout opens
  Stripe's page, and the customer is charged only there.
- `GET /plan` answers `{ current: null, plans: [{ tier, name, priceCents }] }` from the `Plan` table (paid tiers) when there is no subscription.
  Without `plans` for an overdue customer.
- `/api/me/status` gets `trialEnded: boolean` (every role may read it; `/owed` is for admins only).
- The blocked screen, when `trialEnded`: "Your free trial has ended. Your data is safe. Choose a plan to go on. Your campaigns stay paused until you
  start them." An admin gets the plans, a member "Ask an admin of your organisation to choose a plan". No invoices, no "Manage card".
  If `/me/status` doesn't answer, today's screen is shown.
- With `?success=1` the screen checks at once and again after 5, 15 and 30 seconds (`/sync` allows 6 a minute), then leaves the button. `useSearchParams`
  in a client component, because a layout gets no search parameters.
- `/billing` shows the same plans to a running trial.

### An operator gives more time (platform-service)

- `PATCH /organizations/:id/status` takes an optional `trialDays` (whole number, 1 to 30), only with `status: "TRIAL"`. It sets
  `trialEndsAt = now + trialDays` in the same transaction, under the subscription lock that `changeOrgStatus` already takes, and the audit row
  holds the new date. It also extends a trial that is still running.
- `status: "TRIAL"` without `trialDays` when the trial is over → 409 `trial_ended`: "The trial is over. Say how many days to add." The admin page
  then asks for the days (suggests 14).
- Lifting a suspension stays as it is: it doesn't extend anything, so an ended trial is paused again by the next run. That is right.
- **An extension gives time, not money:** the 25 calls, 50 leads and $10 are for the whole trial. Someone who needs more gets a plan, or `ACTIVE`.
  A former customer's earlier calls and leads count too, so a new trial helps them little; give them `ACTIVE` instead.
- Setting only a paid plan on a trial doesn't open it. Set `ACTIVE` too, as today.

### What is waiting when a trial pauses

| Work | What stops it | Afterwards |
|---|---|---|
| Running call campaign | `assertWithinQuota` before each lead; the sweep every minute (`sweep.ts:61`) | Paused with a reason; the customer presses Start |
| Queued campaign job | `isOrgBlocked` in `workers/index.ts:41` | Same |
| Postponed calls, follow-ups that are due | `sweep.ts:155` pauses the campaign; `placeCall` refuses | Same. More than 7 days late: only by Start |
| Outreach, cold and marketing sequences | `pauseBlockedOrgs` before each tick | Resume by hand |
| A call that is on the line | Goes on (2 minutes at most). Its result is saved and qualified once, within the $1.50 | — |
| Nightly scores, weekly digest | Only for `TRIAL` and `ACTIVE`, plus `isOrgBlocked` | Next time |
| Webhooks to the customer | `webhookDeliveryWorker.ts:66` | As for overdue customers |
| Opt-outs and replies | Go on, on purpose (CAL-124) | — |

Nothing starts by itself after paying. No change is needed here, only tests for the campaign and outreach rows.

### The reminder emails

They exist and already say that campaigns are paused and data is kept, which now becomes true. But the text says "Plans start at **$49/month**"
(`notification-service/src/emails/trialExpiry.ts`). D-028 says $99. It also quotes a named customer, although Callora isn't live (question 3). No email is added when
the trial pauses. The job runs once a day, so a reminder that fails isn't sent again; that stays.

## 5. The $10

### Every action that costs money

| Action | Vendor | Limit today | For a trial afterwards |
|---|---|---|---|
| Campaign, outreach and demo calls: all go through `placeCall` | Vapi, Twilio | 20 calls, 50 cents of the cap each, no maximum length of ours | 25 in total, 120 seconds each |
| Practice calls | none | counted in the 20 | not counted; still refused once the 25 are used |
| Start of a campaign run; the sweep's run | none by itself | reserves 100 cents | reserves nothing |
| Gateway reservations: `POST /api/vapi/*` 50 cents, `POST /api/leads/*` 25 cents | none by itself (sync; enrich, which reserves its own) | adds to the cap | reserves nothing |
| Lead search (`/internal/scrape`) | Google Places | 5 cents of the cap; the lead limit counts only leads that were stored, and starts again each month | 5 cents of the $1.50; 50 leads in total |
| Enrichment | none: reads the public website | 3 at a time | same |
| Scoring leads, qualifying calls, nightly scores, digests, prompt test runs | Gemini | 1 cent of the cap per 25 requests, rounded up for each piece of work | same, of the $1.50 |
| Transcript search (embeddings) | Gemini | switched off; has the check | same |
| Cold, marketing and test emails | Resend or SMTP | the first two are switched off; 1 cent of the cap each | same, of the $1.50 |
| Callora's own emails (confirm, welcome, reset, two reminders, qualified lead, digest) | SMTP or Resend | hourly limits; one per call | same; 50 cents set aside |
| A phone number | Twilio | switched off; and only after a payment | same |
| Transfer to a person | none: the tool only answers with text, no transfer takes place | — | must be limited before transfers are built |

Not included: servers and shared pool numbers ($1.15 a month each, `numberProvisioner.ts:45`). They don't grow with one trial.

### The arithmetic

| | Calculation | At most |
|---|---|---|
| Calls | 25 × 2 minutes × 15 cents | $7.50 |
| Everything else | lifetime counter | $1.50 |
| Callora's own emails | 500 at 0.1 cent; a trial normally gets fewer than 50 | $0.50 |
| **Total** | | **$9.50** |

50 cents are left for rounding and for one call too many exactly at a change of month.

A normal trial needs well under $1.50 for the rest: 3 searches 15 cents, their scores 3, 25 qualified calls 25, 14 nightly scores 14, two or three digests 3:
about 60 cents. That leaves room for about 15 more searches.

| Price | In the repo | Real price |
|---|---|---|
| A call minute, everything included | 50 cents reserved per call, no price per minute | **[check]** about 10 to 15 cents: Vapi's fee, speech, voice, `gpt-4o-mini`, Twilio's line. No voice is chosen in `createCall`, so Vapi's default decides. **[check]** Singapore mobile numbers separately |
| A Places search | 5 cents (`SEARCH_CENTS`) | **[check]** about 3.5 cents: phone, rating and opening hours are in the dearer price group |
| Gemini `flash-lite` | $0.075 and $0.30 per million tokens (`tenantMarginWorker.ts:22`) | **[check]** about $0.10 and $0.40. 25 requests of 2,000 tokens in and 200 out: 0.7 cents, so 1 cent is enough |
| An email | 1 cent reserved; 0.1 cent in the comment of `coldEmailBilling.ts` | **[check]** below 0.1 cent |

**The one price that matters is the call minute.** The limit holds up to 16 cents (25 × 2 × 16 + $2.00 = $10.00). Read it from Vapi's report of the
planned test call to Kavinda's own phone (D-024) before sign-up opens. If it is higher, shorten `callSeconds`. With Vapi's own 10 minutes, 25
calls could cost $37.50, so a maximum length is necessary, not optional.

### How it is enforced

- **billing-service, `assertSpendCap`:** `/internal/spend-cap/check` accepts an optional `action`. The gateway already sends one. Inside the transaction, after the
  row lock, it reads the organisation's and subscription's status. If `onTrialMoney`:
  - `action: "call"`: refuse (402) if `trialUsage.calls >= 25`; else ok, nothing added.
  - `call-trigger`, `lead-scrape`, `campaign-run`: ok, nothing added.
  - Anything else, also without `action`: the monthly counter isn't reset, and `currentMonthCents + cost` must stay within
    `min(monthlyCapCents, 150)`. The daily counter goes on normally.
  Everyone else: exactly today's code. `action` is ignored.
- `releaseSpendCap`: for a trial the month always counts as the same one.
- **After paying** the row is an ordinary one again: the caps stored in it were always the normal ones, at most $1.50 of the trial is in the first month's total,
  and the next month starts at zero.
- **calling-service:** `assertWithinTrialCap` compares `trialUsage.calls` with 25. In the claim it runs after `chargeInTx`, whose update holds the
  month's row, so simultaneous claims take turns as today. Calls that Vapi certainly refused give their unit back
  (`claims/index.ts`, `giveBack`); unknown ones keep it. `UsageRecord` also survives the deletion of a lead, `CallLog` doesn't necessarily.
  For a trial `createCall` gets `maxDurationSeconds: 120`. `maxDurationSec` from outreach stays ignored.
- `TRIAL_CALL_CAP` is removed from the code and from the admin catalogue.
- **shared, `assertWithinQuota`:** for a trial, "call" and "lead" compare the sum of all months with 25 and 50. It returns how many leads a trial has left (null for
  everyone else), so that a search asks for no more than that. Today one search can go 19 over.
- A trial call whose real cost comes back above 30 cents is reported once per call through `reportError`, without the number: the price has changed.

Rejected: a lower `SpendCap` row per trial (it resets, and has to be raised on payment, which can fail); limits in the FREE `Plan` row (monthly,
editable, and `seed:plans` doesn't change existing rows); a new column for the lifetime total (not needed).

## 6. Tasks

Two pull requests. **PR 1 (money)** changes nothing for paying customers and can go first. **PR 2 (pause)**: paying must work before anything pauses.

### PR 1

| # | Role | Files | Work |
|---|---|---|---|
| 1 | backend-dev (shared) | `shared/src/quota/trial.ts` (new), `quota/index.ts`, `quota/gemini.ts` | Section 3; `assertWithinQuota` for trials; `reserveSpend(..., { action })`; the refusal text no longer says "daily or monthly" |
| 2 | backend-dev (billing) | `src/spendCap.ts`, `src/routes/internal.ts`, `src/routes/billing.ts` (`GET /spend-cap` adds `trial: true`) | Lifetime counter and `action` |
| 3 | backend-dev (calling) | `src/services/{trialCap,vapi,vapiClient,callResult}.ts` | 25 in total, 120 seconds, `action: "call"`, cost warning. `placeCall` reads the status once, where it reads `sandboxMode` |
| 4 | backend-dev (lead) | `src/routes/internal.ts` | Ask for no more leads than are left; the refusal for a trial needs an `explanation` that the page shows |
| 5 | backend-dev (campaign) | `src/routes/campaigns.ts`, `src/workers/{sweep,campaignWorker}.ts`, `src/lib/stopReason.ts` | `action: "campaign-run"`. A trial's used-up calls are `WORK_PAUSED_TRIAL_CALL_CAP`, not "Start next month": with 25 in both limits the worker's own check now refuses first |
| 6 | backend-dev (platform) | `src/lib/secretCatalog.ts` | Remove `TRIAL_CALL_CAP` |
| 7 | frontend-dev | `src/components/spend-cap-card.tsx`, `src/app/actions/spend-cap.ts` | A trial sees "Your trial includes 25 calls of up to 2 minutes and 50 leads in total", no amounts |
| 8 | main session | `docs/ops/DEPLOY_PROD.md`, `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md`, `docs/backlog.md` | Remove `TRIAL_CALL_CAP`; CAL-261 keeps only the limits of paid plans |

### PR 2

| # | Role | Files | Work |
|---|---|---|---|
| 9 | backend-dev (billing) | `src/services/{trialPayment (new),overdue,planChange}.ts`, `src/routes/{billing,internal}.ts`, `src/middleware/requireAuth.ts` (comment) | Section 4: payment check, `/sync`, `/checkout`, `GET /plan`, the rule in `readOverdue` |
| 10 | backend-dev (campaign) | `src/workers/trialExpiryWorker.ts` | The four steps |
| 11 | backend-dev (platform) | `src/lib/orgStatus.ts`, `src/routes/organizations.ts` | `trialDays`, `trial_ended` |
| 12 | backend-dev (auth) | `src/routes/me.ts` | `trialEnded` |
| 13 | backend-dev (notification) | `src/emails/trialExpiry.ts` | Correct price; the quote (question 3) |
| 14 | frontend-dev | `src/app/(dashboard)/{layout,blocked-screen,blocked-actions}.tsx`, `(dashboard)/billing/page.tsx`, `src/components/{choose-plan (new),TrialBanner}.tsx`, `src/app/actions/{plan,billing-status,onboarding}.ts`, `src/lib/refusal.ts`, `src/app/admin/tenants/[id]/StatusControls.tsx`; delete the unused `(dashboard)/billing/upgrade/route.ts` and `startCheckout` | Plan choice as one component and one Server Action. The banner gives the end date and no longer promises a number of one's own, which can't be bought yet. `refusal.ts` for `PAST_DUE`: "Your account is paused. An admin can open it again on the Billing page." |

**Order.** 1 first. Then 2 to 7 in parallel. In PR 2: 9 first, then 10 to 14 in parallel. qa writes tests with each task. PR 2 is merged only as a whole. One deploy may contain both;
start `io` before `core`. If `core` is first, billing answers 404 and nobody is paused that day.

## 7. Schema and cross-cutting checks

**No migration.** All sums use the existing unique index on `UsageRecord (organizationId, periodStart)`.

- **Tenant scope:** every new query takes the organisation from `req.user` or, on `/internal`, from a caller with the internal token. Stripe customer ids only from
  own rows, and a subscription whose `metadata.organizationId` names another organisation is ignored.
- **Secrets:** no new ones. Stripe through `ensureStripe()`.
- **Quota and spend cap:** both stay in front of every call. A check that fails still means no call (D-016).
- **DNC, consent, calling hours:** unchanged, in `preflight`, before any money check.
- **Webhooks:** unchanged. The Stripe event stays the normal way in.
- **Audit log:** pause (`trial_expired`), found payment, operator's extension with its new date.
- **Deletion:** organisations being deleted are neither paused, reminded, opened nor asked about.

## 8. Tests and acceptance criteria

**Shared / billing, money**
1. A trial that starts on the 25th has the same 25 calls, 50 leads and $1.50 on the 5th of the next month.
2. Two reservations at once that both would fit alone: one is refused. Exactly 150 cents pass, 151 don't.
3. The `action` values add nothing for a trial, and add exactly today's amounts for `ACTIVE`, `PAST_DUE` with a paid subscription, and a Stripe trial.
4. A paused trial's late qualification counts in the lifetime counter, also in the next month.
5. After paying: normal caps at once; a new month resets; `/release` works for both.
6. An operator's higher cap doesn't lift a trial over $1.50; a lower one counts.
7. Cross-tenant: another organisation's usage, cap and status change nothing.

**Calling**
8. The 25th call goes out, the 26th answers `trial_call_cap_exceeded`; with 24 used, two at once make one call (real Postgres: extend `tests/integration/repeat-calls.check.mjs`).
9. A refused call gives its unit back, an unknown one doesn't. Practice calls count for nothing. Deleting a lead gives no call back.
10. The request to Vapi has `maxDurationSeconds: 120` for a trial and no such field for anyone else. Demo and outreach calls too.
11. Billing unreachable: no call.

**Leads, campaigns**
12. With 45 leads, a search asks Google for 5; with 50, Google isn't asked, and the page says that the trial's leads are used up.
13. A campaign that uses up the calls shows the trial's text. A run start doesn't change a trial's counter.

**The job**
14. An ended trial is paused, with one audit row; again the next day: no change and no second row.
15. Not paused: trial still running; Stripe trial (`TRIALING` with id); `ACTIVE`; suspended; being deleted; extended between list and write; paid at each point in the race table, in both orders.
16. Billing answers `paid`, `paying`, nonsense, 500 or not at all: not paused, and the next one in the list still is.
17. Paused for 14, 15 and 60 days: still paused, and Stripe isn't asked to cancel. A really overdue customer is still closed after 14 days (existing tests stay).
18. A lost event: a paused trial with a paid subscription at Stripe opens in the next run. No customer id: Stripe isn't asked.
19. Reminders only at 7 and 1 days, only for our own trials; nothing is sent on the day of the pause.

**Paying**
20. Paused trial, admin: `GET /plan` lists plans, `POST /checkout` gives a page, the event opens the account. Member: 403. A customer with an unpaid invoice: 402 on both, no Stripe request.
21. `/sync` without a stored id: finds the payment and opens; finds none: `synced: false`; another organisation's subscription on the list: not used.
22. The event and `/sync` at the same moment: one active subscription, right plan, onboarding not set back for someone who had finished it.
23. A half-deleted organisation gets none of this.
24. Update the lists that need a decision: `overduePay.test.ts` (`CLOSED`, `PLAN`), `tests/tenant-auth-guard.test.ts` (routes behind `authenticateBilling`), `tests/refusal-text.test.ts`, `leadSearch.test.ts`, `trialCallCap.test.ts`,
    `orgBlocked.test.ts` where `TRIAL_CALL_CAP` or the old text appears.

**Platform, frontend**
25. `TRIAL` with 14 days: open, and the next run leaves it. Without days on an ended trial: 409. 0, 31, 1.5 or days with another status: 400. The audit row and the date are saved together or not at all.
26. In a browser at 375 px and on a desktop, light mode: paused as admin and as member, return from Stripe with an early and a late event, a running trial on `/billing`, an overdue customer still sees invoices.

## 9. Questions for Kavinda

1. **May a trial call last at most 2 minutes?** Needed for $10 with 25 calls. The AI is cut off then. *Recommendation: yes*, and say it in the settings page. The alternative is fewer calls: 10 calls of 5 minutes cost the same.
2. **What about someone who bought credit during the trial?** "Go live" at sign-up sells credit, not a plan, and nothing in the code spends that credit. *Recommendation:* the trial still pauses and keeps the trial's limits, as D-029 says;
   the credit stays and is refunded on request. Change "Go live" to choosing a plan before sign-up opens (new backlog item).
3. **May the customer quote in the reminder email go?** ("Maya R., Head of Ops", "38% more calls".) *Recommendation: remove it*, unless it is real and she agreed. The price is corrected to $99 in any case.

Not urgent: how long the data of a paused trial is kept. Decide it with CAL-121. Until then it stays.

## 10. Risks and rollback

- **A wrong price per minute** breaks the $10. See section 5: check before sign-up opens.
- **Vapi's `maxDurationSeconds`** is from its documented settings but isn't used in this repo yet **[check]** on the test call that a call really ends at 120 seconds.
- **`reserveSpend` without `action`** in a call path would count against the $1.50 and stop a trial's calls early. It fails safe; test 3 and a source check that `placeCall` passes `"call"` cover it.
- **Existing test organisations** with old monthly totals above $1.50 can no longer search until they pay or are `ACTIVE`. Callora isn't live, so nobody real is affected.
- **The day of the pause** may be missing in the nightly cost report, which reads only `TRIAL` and `ACTIVE` organisations. The same is true for overdue customers. Not changed here.
- **Rollback:** revert PR 2; paused trials then need `TRIAL` set by an operator, or the old job would close them 14 days after the pause. Reverting PR 1 changes no data.

## Log

- 2026-12-28 architect: plan written.
- 2026-12-28 Kavinda: yes to all three questions of section 9 (D-030).
- 2026-12-28 main session: PR 1 built. Differences from the plan: the refusal of a trial has the scope `trial`; a trial that reaches the
  plan's own limit inside the claim gets the trial's reason too; `POST /campaigns/:id/call` compares with the trial's calls left.
  Vapi's documentation confirms `maxDurationSeconds` (10 to 43,200 seconds, 600 without it).
