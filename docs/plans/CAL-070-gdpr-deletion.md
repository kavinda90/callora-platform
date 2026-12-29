# CAL-070 — Deleting an organisation works

needs-approval: yes (data deletion and billing) · type: bug, security · owner: architect, then backend-dev, frontend-dev, qa, devops · services: `shared/`, crm, billing, calling, campaign, lead, notification, frontend

## Spec

**Problem.** `DELETE /api/privacy/delete` always fails (CAL-061 review, finding 2; CAL-068 review, finding 5). Read in the code, not run:
- `services/crm-service/src/routes/privacy.ts:353` calls `tx.apiKey`, a model that no longer exists. Everything rolls back, so nothing is deleted and nobody is signed out.
- Stripe is cancelled first (`:248-261`). The resulting `customer.subscription.deleted` webhook sets the organisation `CANCELED` (`billing-service/src/routes/billing.ts:455-466`), which gets 402 on this route, so the admin cannot retry. A retry that got through would probably fail on cancelling twice.
- A second failure hides behind the first: `:301-309` gives every contact `phone: ""`, but `(phone, organizationId)` is unique. Two or more contacts will roll it back.
- The button has never reached the route. `frontend/src/app/actions/gdpr.ts:30,65` calls `/api/gdpr/*`, which does not exist, and `:73` sends `reason: null`, which the route rejects.

**User story.** As an organisation admin who asks for deletion, my organisation stops calling, emailing and charging, its users lose access, and the data is erased. If something fails, I can try again.

### What holds the data (all 80 models)

"Anon" means overwritten, "soft" means hidden but the content stays, "—" means untouched. All of "Today" is intent only, because of the rollback.

| Models | Today | Export | Part 1 | Later |
|---|---|---|---|---|
| User, PasswordResetToken | anon; tokens deleted | users (safe fields) | as today, plus clear `ssoProvider`, `ssoSubject` | |
| Organization | anon some fields, `CANCELED` | whole row, **including the Zapier token** | as today, plus clear the Zapier token | drop token from export |
| Contact | anon name, phone, email, address | yes | as today, unique placeholder phone | tags, GHL id |
| Lead | anon name, phone, address, notes | yes | as today, but **keep phone where `doNotCall` or `consentGiven`** (L2) | enrichment, score reason, consent IP |
| CallLog | redact transcript, summary | yes (transcript cut at 5,000) | as today | |
| Campaign, Deal, Task, Note | soft | yes | soft | erase content (L3) |
| DealHistory | — | no | — | erase `reason` |
| Blacklist | soft | yes | **untouched** (L1) | |
| DNCEntry, DncEntry, EmailSuppression | — | no | untouched (L1) | L1 |
| PublicApiKey | wrong model, the bug | no | deleted | |
| GhlConnection, GhlSyncEvent | — | no | deleted | |
| CalendarConnection | — | no | deleted | |
| CalendarBooking, AvailabilityRule, EscalationRoute, PricingItem | — | no | — | erase |
| TenantWebhook, WebhookDelivery | — | no | webhooks off | erase URLs, secrets, payloads |
| EmailCampaign, EmailRecipientList, EmailCampaignList, EmailRecipientListMember, EmailSend, EmailTemplate, EmailAutomation, EmailAutomationRun | — | no | sending stopped | erase (L1 for unsubscribes) |
| ColdSequence, ColdSequenceStep, ColdRecipient, ColdSend, ColdReply, OutreachSequence, OutreachStep, OutreachRecipient | — | no | sending stopped | erase (L1) |
| CallEmbedding, CallToolEvent, CallSignal, CallScorecard, CoachingDigest, CoachingInsight, LeadIntentEvent, PromptTrial, PromptVariant, PromptShadowRun, PromptShadowResult | — | no | — | erase (L4) |
| Subscription, UsageRecord | — | yes | subscription `CANCELED` | L5 |
| CreditLedger, CreditTransaction, TenantProvisioning, SpendCap, DunningState | — | no (Stripe invoices: yes, 100) | dunning `CANCELED` | L5 |
| OrgVapiNumber, LocalPresenceNumber, NumberReputationCheck | organisation's number columns cleared, number not released | no | released by the webhook if subscribed | release all |
| AuditLog, EmailLog | adds a row; — | EmailLog only | adds rows | L6 |
| ColdEmailDomain (tenant-owned), ColdEmailSender, ColdEmailDomainReputation | — | no | — | retire tenant domains |
| TenantConcurrency, TenantMarginSnapshot, CampaignCostRollup, CohortFunnelSnapshot | — | no | — (no personal data seen) | |
| PlatformUser, Plan, PlatformSecret, KeyAccessLog, CallWindowConfig, StripeWebhookEvent, ResendWebhookEvent, ColdEmailVerification, CampaignTemplate | not tenant data (ColdEmailVerification caches addresses) | no | — | verification cache expires |

**Outside the tables**
- **Queues.** Delayed calls, email batches, sequence sends, automation ticks and webhook deliveries stay queued. They must do nothing when they run; they need not be removed.
- **Stripe.** Subscription cancelled. Customer, invoices and saved card stay (L5).
- **Vapi** keeps recordings and transcripts (L4). **GHL and calendars:** Part 1 deletes our tokens; the customer's own copies stay (L7).
- **Access.** Logins end by token version (CAL-061). API keys, the Zapier token and the GHL webhook lose access by the deletions above. Cold-email unsubscribe links must keep working.

### Order of steps and retry

Who and how are unchanged: a signed-in `ADMIN` of an organisation that can use the app, `confirmation: "DELETE_MY_ORG"`, and in the UI the typed organisation name. Deletion cannot be undone.

1. **Mark and stop** (one transaction). Set `Organization.gdprDeletedAt` if empty; from now on it means "deletion requested". Stop campaigns, email campaigns, automations and their runs, cold and outreach sequences, tenant webhooks and dunning. Write `GDPR_DELETE_REQUESTED`.
2. **Cancel Stripe.** Already cancelled, not found or no subscription counts as success. Any other error returns 502 saying that sending has stopped, deletion is not finished, and to retry.
3. **Erase and revoke** (one transaction, "Part 1" column), including the `GDPR_DELETE` audit row, so no deletion exists without its record.

| Fails at | State | Retry |
|---|---|---|
| 1 | nothing changed | run again |
| 2 | marked and stopped, still subscribed | cancels, then erases |
| 3, or the process dies after 2 | cancelled, not erased | step 2 passes, step 3 runs |
| response lost | done | 401; nothing to do |

For this to work, a marked organisation's status is changed only by step 3: billing webhooks and the trial and dunning workers leave it alone. The route also accepts a marked organisation whatever its status.

### Part 1 — make the existing promise work (CAL-070)

**Acceptance criteria.** "Marked" means `gdprDeletedAt` is set.

1. **Real Postgres, in CI.** A check applies the committed migrations, seeds two organisations (each with 2+ users and contacts, and rows in every table Part 1 changes) and calls the real route with the real Prisma client; Stripe alone is faked. It returns 200 and fails against today's code. It is not skipped in CI.
2. After it, every row matches the "Part 1" column. Every row of the other organisation is unchanged.
3. Old tokens of every user get 401, their old passwords do not log in, and the old API key and Zapier token are refused.
4. `Blacklist`, `DNCEntry`, `DncEntry` and `EmailSuppression` rows are identical before and after. Leads with `doNotCall` or `consentGiven` keep phone and consent fields.
5. With Stripe failing: 502; marked, sending stopped, nothing erased or signed out. A second request with Stripe working returns 200.
6. With step 3 forced to fail after Stripe succeeded, then the `customer.subscription.deleted` webhook delivered: the same admin retries and gets 200. A subscription Stripe reports as already cancelled or missing also gives 200.
7. Only step 3 writes `GDPR_DELETE`; `GDPR_DELETE_REQUESTED` and `GDPR_DELETE` carry actor and organisation and no name, email or phone taken from the data.
8. For a marked organisation, no call is dialled (`/internal/call`, `/internal/outreach-call`), no email is sent on its behalf (queued campaign batch, cold send, automation tick, `/internal/send-email`), no metered use is accepted, no number is bought, and checkout and top-up are refused. Tested with jobs queued before the request, and with a sequence started after a failed step 2.
9. For a marked organisation, `checkout.session.completed` and `customer.subscription.created/updated` do not change its status or buy a number, and cancel the new subscription; `invoice.payment_failed` sends nothing; `subscription.deleted` still releases the number.
10. Trial expiry and dunning neither email a marked organisation nor change its status.
11. Inbound events for a marked organisation store no new personal content and cost nothing: a cold reply creates no contact or task and is not classified, and the end-of-call webhook stores no transcript or summary. Unsubscribes and opt-outs are still recorded.
12. A missing or wrong confirmation is 400 and a non-admin is 403, with nothing changed. The organisation comes only from the token.
13. The UI calls `/api/privacy/export` and `/api/privacy/delete`, succeeds with and without a reason, shows the server's message on failure, and on success ends the browser session and lands on `/login`. The real-Postgres check also gets 200 from the export.
14. No migration. Typecheck and `npm run test:all` pass.
15. **Manual, Stripe test mode, built bundles:** from Settings, Data, delete a subscribed organisation with two contacts. Stripe shows it cancelled, sign-in fails, and no later webhook changes the status.

**Migration:** none. `gdprDeletedAt` already exists.

**Compliance and security notes**
- CLAUDE.md rules 1, 4, 5 and 7. Every statement, including raw SQL (tagged only) and child tables, is limited to the caller's organisation.
- Part 1 keeps more than today's code intends to (Blacklist, phones carrying consent or opt-out), because keeping can be undone and erasing cannot.
- It stops new sends; it cannot hang up a call already in progress.
- If a failed attempt has already left an organisation `CANCELED` and unmarked, an operator has to restore its status. None is expected, as the product is not live.
- `shared/src` changes outside Prisma need the architect's sign-off.

### Part 2 — the rest of the erasure (new item, before go-live)

Everything in the "Later" column, release of all numbers, and an export that covers what we hold. After Part 1 the screen's "anonymises all personal data" is still untrue, so Part 2 must ship before real customers. It waits on L1 to L5.

**Out of scope:** undo or a grace period; platform-admin deletion; deleting a single contact or lead; signing out on 401 generally (CAL-023); the standalone gateway (CAL-037).

### Decisions for Kavinda

None blocks Part 1. Periods are my recommendation, not legal advice; please confirm them with counsel.

| # | Question | Recommended default |
|---|---|---|
| L1 | Keep opt-out records (blacklist, do-not-call, suppression, unsubscribes)? | Keep indefinitely |
| L2 | Keep consent evidence, including the phone or email it belongs to? | Keep 5 years, then erase |
| L3 | Anonymise or erase CRM records and free text? | Erase free text; keep anonymous rows for counts |
| L4 | Recordings, transcripts and what is derived from them, here and at Vapi? | Delete at once; keep call time, duration and outcome |
| L5 | Invoices, ledger, unused credit, unbilled usage, saved card? | Keep financial records 7 years; detach the card; refund unused credit on request; do not bill the unbilled usage (as today) |
| L6 | Audit logs (including the typed reason) and email logs? | Audit 7 years; email logs 12 months |
| L7 | Data already copied to the customer's GHL or calendar? | It is theirs; say so in the privacy notice |
| L8 | Overdue, suspended and cancelled organisations cannot request deletion today. Allow it? | Yes, before go-live, as its own change |

## Technical plan (Part 1)

Planning only. The build waits for Kavinda's approval.

### Approach
Setting `Organization.gdprDeletedAt` closes the organisation. Two shared functions enforce it. `checkTenantSession` reports a marked organisation as
`CANCELED`, so the existing gate in all eight tenant services answers 402. `meterAndCharge` and `assertWithinQuota` refuse it, so queued calls and
emails stop at a check they already make. Paths that skip both get a small check of their own (decision 1). The deletion route then marks, asks
billing-service to cancel Stripe, and erases, and each step can be repeated.

There are two PRs. PR 1 does nothing until an organisation is marked, and nothing marks one until PR 2.

**Sign-off (CLAUDE.md §6): I approve these changes in `shared/src`:** `auth/index.ts` and `quota/index.ts`. They affect every service, so all three
bundle images are rebuilt. No new dependency, no migration, no change to a production setting.

"Tested" below means run on a scratch Postgres with the committed migrations (pgvector parts removed) and the real Prisma 5.22 client. The rest is read
in the code. Nothing was run against Stripe, Vapi or Resend.

### Corrections to the spec
- **The Delete button can never be pressed.** It needs the organisation's name from `GET /api/settings`, which doesn't return it
  (`campaign-service/src/routes/settings.ts:84-91`). Nothing in the app links to `/settings/data` either.
- **A blocked admin can't get back to that page.** When `/api/settings` answers 402, the dashboard layout reads the missing step as "onboarding not
  finished" and redirects to the wizard (`(dashboard)/layout.tsx:42`, `actions/onboarding.ts:44`). A retry after a reload would fail on this too.
- **Every subscribed organisation would get 502 in production.** crm-service reads `STRIPE_SECRET_KEY` from the environment (`lib/stripe.ts`, against
  rule 2), and `core` has no such key (`docker-compose.compact.yml`).
- **A number is never released today.** Billing posts to `/internal/release-number`, which doesn't exist, and ignores the 404 (`billing.ts:551-557`).
  The real route is `/internal/numbers/release`. In the compact stack, `io` also has no `CALLING_SERVICE_URL` (CAL-069).
- **Criterion 8, "a sequence started after a failed step 2":** the start itself now gets 402. The test sets the row to `RUNNING` directly.
- **Criterion 11:** an opt-out written in a cold *reply* is not recorded, because only Gemini recognises it. Unsubscribe links, complaints and spoken
  opt-outs are.
- **L3 and L4 are touched after all.** Criterion 2 erases transcripts, summaries and lead notes, which can't be undone. See Decisions for Kavinda, below.

### Decisions
**1. What stops a marked organisation.**

| Layer | Stops |
|---|---|
| `checkTenantSession` returns `orgStatus: "CANCELED"` when marked | Every signed-in route behind the status gate: checkout, top-up, card, portal, campaign and sequence start, demo call, scraping, scoring |
| `meterAndCharge`, `assertWithinQuota` throw their existing quota errors | Queued campaign calls (campaign ends `PAUSED_QUOTA`), outreach calls, cold, outreach and marketing sends, automation email, API keys (429 until step 3 deletes them), `/internal/scrape` |
| Step 1 sets the records to a stopped state | The same workers, before they reach the meter |

The spend cap can't be the shared check: cold email ignores its failure (`coldEmailBilling.ts:59-70`) and no worker call uses it.

Costly paths that skip the meter, or meet it too late, and their check:

| Path | Check |
|---|---|
| Sandbox calls; the stub lead that `/internal/outreach-call` creates before dialling | Start of `initiateCall`, and the route's own organisation lookup |
| Number purchase, queued or direct | `provisionDedicated`, before buying |
| Tools during a live call: email, booking, transfer | `resolveContext` returns null, which every tool already treats as a refusal |
| Email without `organizationId`: trial expiry, coaching, qualified lead, payment failed | The sender (campaign and billing) |
| `/internal/send-email` with one | An explicit check: it carries on when the meter fails for another reason (`send.ts:123`), and the quota branch would log the address |
| Gemini, metered after use or not at all: qualification, reply classification, scorecards, coaching, embeddings | `/internal/qualify`, `coldReplyClassify`, the two campaign workers, the Vapi webhook. The scorecard worker would otherwise pay to score `[REDACTED]` |
| Stripe usage, including hourly number rental | `reportUsage` |
| Card retry for a dunning row loaded before the mark | Start of `processOneDunningRow` |
| Tenant webhooks | `active: false`, read by the delivery worker |

A call or send that passed its check just before the mark still goes out. That is the same case as a call in progress.

**2. `gdprDeletedAt` can change meaning.** It is written at `privacy.ts:360` and returned at `:397`. Nothing reads it: not the soft-delete extension
(which covers eight other models), auth, admin pages or the frontend. No row has it set, because that transaction always rolls back. The mark
decides access, so a status change by an admin or the anomaly worker can't reopen a marked organisation.

**3. The route.** `DELETE /api/privacy/delete`, with the logic in a new `crm-service/src/services/orgDeletion.ts`, on `rawPrisma`:
1. **Mark and stop**, one transaction. `updateMany` where `gdprDeletedAt` is null. If it changed the row, write `GDPR_DELETE_REQUESTED`. Then always
   stop what is running, so a retry repeats it.

   | Records | New state |
   |---|---|
   | Campaign, unless `DRAFT`, `COMPLETED`, `CANCELLED` or `FAILED` | `CANCELLED` |
   | EmailCampaign `SCHEDULED` or `SENDING`; cold and outreach sequences `RUNNING` | `PAUSED` |
   | EmailAutomation; its runs that are `RUNNING` | `active: false`; `CANCELED` |
   | TenantWebhook | `active: false` |
   | DunningState, unless resolved | `CANCELED` |
   | GhlConnection | `REVOKED`, so its webhook stores no new contacts |
2. **Cancel**, through a new `POST /internal/deletion/cancel-subscription` in billing-service, which owns Stripe and has the key. It answers 409
   unless the organisation is marked, so this unauthenticated internal route can't cancel a live customer. No subscription is 200. If Stripe rejects
   the request, look the subscription up: cancelled or missing is 200, anything else 502. crm-service turns any failure or timeout (20 s) into 502.
3. **Erase**, one transaction. Lock the organisation row, return 200 if a `GDPR_DELETE` audit row exists, otherwise erase the "Part 1" column, set
   both statuses to `CANCELED` and write `GDPR_DELETE`.

- **Two requests at once:** only one writes each audit row. Tested: two concurrent marks changed 1 and 0 rows.
- **Lock with `FOR NO KEY UPDATE`.** Plain `FOR UPDATE` blocks every insert that refers to the organisation, including webhooks. Tested: inserts carry on.
- **Large organisations:** 57,000 row updates (16,000 contacts, 16,000 leads, 16,000 calls and 9,000 lead phones) took 1 s in one transaction on a laptop. Raise the
  timeout from 60 s to 240 s, under Node's 300 s `fetch` limit. At a tenth of that speed it still covers about 1.4 million updates. Beyond that it rolls back, stays stopped, and an operator runs the same function with a
  longer limit. I rejected erasing in batches: it leaves half-erased data.

**4. Unique constraints.**

| Constraint | Handling |
|---|---|
| `Contact (phone, organizationId)` | `deleted:<contact id>`, in one tagged `$executeRaw` limited to the organisation, which also sets `updatedAt`. Tested: 16,000 distinct values, other organisation unchanged; today's code fails with P2002 |
| `User.email`, across all organisations | `deleted+<random UUID>@callora.local`. Today's value comes from the user id, so someone could register it first and block the deletion |
| `User.verifyToken`, `Organization.zapierTriggerToken` | Null, which may repeat |
| `Contact (organizationId, ghlContactId)`, Blacklist, DNC and suppression tables | Not written |

Lead phones become null only where `doNotCall` and `consentGiven` are both false.

**5. Auth for the retry.** `TenantSession` gains `deletionRequested`. crm-service gets a second middleware, used only by the privacy router: the same
checks, but it lets a marked organisation through whatever its status. An unmarked `PAST_DUE`, `SUSPENDED` or `CANCELED` one still gets 402 (L8).
Every other route becomes stricter. The retry works with the same token or a new login, since login has no status check.

The router also gets `GET /api/privacy/status` (ADMIN), returning the name and `deletionRequestedAt`. After a failed attempt the rest of the app answers 402, and the
page still needs the name. Export stays available until the data is erased.

**6. Late webhooks.** Signature checks and event ids stay as they are; each check comes after them.

| Event for a marked organisation | Behaviour |
|---|---|
| Stripe checkout completed, subscription created or updated | No status change, no number. Cancel that subscription, unless already cancelled, and write `GDPR_LATE_SUBSCRIPTION_CANCELLED`. If the cancel fails, 500, so Stripe retries |
| Subscription deleted | Subscription `CANCELED`, organisation untouched, number released through the real route. Unmarked: unchanged |
| Payment failed | Nothing |
| Vapi end of call | Status, duration and cost only, then 200. No transcript, GHL push, embedding or follow-up job |
| Vapi live transcript | Only a spoken opt-out: end the call, add the number to the do-not-call list, store no words. The lead's phone may be erased by then, so fall back to the number in the signed event |
| Cold reply | Recorded as unmatched. A classify job already queued marks the reply handled and stops |
| Resend delivery, bounce, complaint; unsubscribe link | Unchanged |
| GHL and calendar OAuth callbacks | No connection saved |
| Zapier token | 401 |

**7. Two PRs, blocking first.** The reverse would allow deletion before sending is safely stopped. Until PR 2, the route fails as it does today. The link to the page is part of PR 2.

**8. CAL-081.** Merge this PR 1 first if it is approved in time: it is small, needs no migration and touches none of `campaignWorker`,
`emailCampaignWorker`, `coldSendWorker`, `emailAutomationWorker` or `outreachOrchestratorWorker`. Expect small conflicts in `vapi.ts`, `internal.ts` and `webhook.ts`. If CAL-081 is ready first, it goes first and this rebases;
neither needs the other to be correct. Whichever merges second makes sure that:
- the marked check runs **before** a recipient is claimed, and a refusal counts as "definitely not sent": no charge, not unknown;
- `meterAndCharge` stays directly before the vendor request;
- a recovery job never restarts a marked organisation's campaign;
- step 3 erases the phone numbers and addresses in the claim records. If that needs a legal answer (L2), ask first.

**Contract**
```ts
// shared/src/quota/index.ts
export async function isOrgClosed(organizationId: string): Promise<boolean>; // marked, or no such organisation; throws if the lookup fails
// shared/src/auth/index.ts: the ok branch of TenantSession gains
deletionRequested: boolean; // when true, orgStatus is "CANCELED"
// billing-service: POST /internal/deletion/cancel-subscription { orgId } -> 200 { cancelled: true } | 409 | 502
```
For a marked organisation `meterAndCharge` throws `QuotaExceededError(kind, 0, 0, units)` and `assertWithinQuota` throws `QuotaError(…, 402)`, as both
do for a missing subscription. They read the mark in the subscription query they already make.

### Changes by owner
Do not commit `shared/src/prisma/generated/**`. Each backend task is one service.

**PR 1: a marked organisation is stopped (24 production files)**
- [ ] **backend-dev, `shared/`, first:** `src/auth/index.ts`, `src/quota/index.ts`. Rebuild.
- [ ] **backend-dev, calling-service:** `src/services/{vapi,numberProvisioner,callTools,callSignals}.ts`, `src/routes/{internal,webhook,callConfig,demo}.ts`.
  In `vapi.ts` also stop the sandbox simulator writing a transcript. In `demo.ts`, store no result if the organisation was marked during the call.
- [ ] **backend-dev, billing-service:** `src/routes/{billing,internal}.ts`, `src/services/stripe.ts`, `src/workers/dunningWorker.ts`. Send
  `x-internal-token` when it is set, as `auth-service/src/routes/me.ts` does.
- [ ] **backend-dev, notification-service:** `src/routes/{send,coldEmailInbound}.ts`, `src/workers/coldReplyWorker.ts`. `/internal/send-email` answers
  `{ ok: true, skipped: true, reason: "ORG_CLOSED" }`, or 409 when `required`, and writes no `EmailLog` row.
- [ ] **backend-dev, campaign-service:** `src/workers/{callCompleted,trialExpiry,coachingDigest,scorecard}Worker.ts`. Exclude marked organisations in each
  query, including all three in trial expiry.
- [ ] **backend-dev, lead-service:** `src/routes/internal.ts` (`/qualify`).
- [ ] **backend-dev, crm-service:** `src/routes/{ghlPublic,webhooks}.ts` (OAuth callback, two Zapier lookups).
- [ ] **qa:** tests 1 to 6; `tests/_stubs/callora-shared.ts` and hand-written mocks of `@callora/shared` need `isOrgClosed`.

**PR 2: deletion works (10 files: 8 production, the check and CI)**
- [ ] **backend-dev, crm-service:** `src/services/orgDeletion.ts` (new), `src/routes/privacy.ts`, `src/middleware/requireAuth.ts`. Share the status gate between the
  two middlewares. Leave `lib/stripe.ts`, which export still uses.
- [ ] **frontend-dev:** `src/app/actions/gdpr.ts`, `src/app/(dashboard)/settings/data/{page,data-page-client}.tsx`, a link in `settings/page.tsx`,
  and `(dashboard)/layout.tsx`: redirect to the wizard only when the step is known. CAL-023 touches the same place; this does not replace it.
  Use the real paths, omit an empty reason, show `message` before `error`, say when a deletion is unfinished, and call `signOut({ callbackUrl: "/login" })` on success or 401.
- [ ] **qa:** `tests/integration/org-deletion.check.mjs` (new), tests 7 to 10.
- [ ] **devops:** `.github/workflows/ci.yml`, `migrations` job: build crm, billing, calling, campaign and notification, then run the check, with a time limit.

**security-reviewer** on each PR. Focus: the privacy middleware, the cancel route, organisation scope of every step 3 statement, and log and audit content.

### Schema
None. No migration.

### Cross-cutting checks
- **Tenant scoping (rule 1):** the organisation comes only from the token. Every step 1 and step 3 statement filters on it. Child tables filter through their parent.
- **Secrets (rule 2):** deletion no longer needs a Stripe key in crm-service; billing uses `getServiceSecret`. Never log or return a Stripe message.
- **Quota and spend cap (rule 4):** stricter for marked organisations, same order for the rest.
- **DNC and consent (rule 5):** no check removed. The marked check is extra and comes first. Opt-out tables are never written by the deletion.
- **Webhook signatures (rule 6):** untouched; raw-body routes stay first.
- **Audit (rule 7):** `GDPR_DELETE_REQUESTED`, `GDPR_DELETE` and `GDPR_LATE_SUBSCRIPTION_CANCELLED`, with ids and the typed reason only.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. **[8] Shared, real code with a fake database:** marked gives `CANCELED` and `deletionRequested`; both quota functions refuse every kind and add no usage. Not marked:
   unchanged. `isOrgClosed` with no row is true, and it throws when the lookup fails. Every tenant service answers 402 (extend `tests/tenant-auth-guard.test.ts`).
2. **[8] calling:** both call routes, also in sandbox mode, make no vendor request, and `/internal/outreach-call` creates no lead. `provisionDedicated`, direct and
   from the queue, buys nothing. Every live-call tool refuses.
3. **[8, 9, 10] billing:** each webhook row in decision 6, including a failed late cancel giving 500 and working on redelivery. `reportUsage` and dunning touch
   nothing, also when the mark lands after the batch was loaded. The cancel route: 409 unmarked with no Stripe call, 200 for none, cancelled and missing, 502 otherwise.
4. **[8, 10, 11] campaign, lead, notification:** each path in decision 1 sends nothing and calls no Gemini. A cold reply leaves no `ColdReply`, contact or task.
5. **[11] Vapi webhook:** no transcript or summary stored. A spoken opt-out reaches the do-not-call list even when the lead's phone is gone. An unsubscribe link still works.
6. **Unmarked control** for every case in 2 to 5: same input, the action happens. Without it these tests prove nothing.
7. **[1 to 8, 12] `org-deletion.check.mjs`, in the pattern of `key-access-log.check.mjs`:** refuse a non-local database, run as a child process with a kill timer, never skip.
   - Real built crm and billing apps, real Prisma client, committed migrations. Answer Stripe at the HTTPS layer, so the real SDK raises its own errors. Refuse and
     count every other request that leaves localhost.
   - Seed two organisations as criterion 1 says. Compare whole rows, as JSON, before and after: the second organisation and the opt-out tables must be identical.
   - Stripe fails then works; step 3 fails (a temporary trigger on `AuditLog`), the deleted webhook arrives, retry; response lost; two requests at once.
   - Call the built worker functions with jobs made before the request: none leaves localhost for the marked organisation, and the other one's do.
   - Old token, password, API key and Zapier token refused. Export returns 200. It must fail against today's route.
8. **Cross-tenant negative:** an ADMIN of B with A's id in the body, query and headers changes nothing in A. A's mark does not affect B.
9. **[12] Auth:** 400, 403 and 402 with nothing changed. A marked organisation passes only on the privacy routes.
10. **[13, 14]** Typecheck, build and `npm run test:all`. The frontend has no test setup, so the security reviewer runs the screen by hand,
    including a reload and a new login after a failed step 2.
11. **[15]** Manual, Stripe test mode, built bundles, by a human. Also confirm Stripe's answer to cancelling twice.

### Risks & rollback
- **A wrong mark locks a whole organisation out.** Only the confirmed route sets it. Until step 3 has run, an operator can clear the field and restart what was stopped.
- **Erasure can't be rolled back.** Reverting the code restores no data; only a backup does. Backups also still hold the erased data, so agree how long they are kept (Part 2).
- **PR 1 changes two functions used on almost every request.** Test 1 covers both; unmarked organisations take the same path with one more column.
- **A customer can pay at checkout just before deletion.** We cancel the subscription, but nothing refunds the payment. The audit row is the signal.
- **"Missing in Stripe" counts as success** (criterion 6), so a key for the wrong Stripe account would hide a live subscription.
- **Rollback:** revert PR 2 first, which removes the way to mark. Keep PR 1 while any organisation is marked, or a half-deleted one starts sending again.

### Order
1. PR 1: `shared`, then the six services in parallel, qa beside them, then review and merge.
2. PR 2: crm-service and frontend in parallel against the contract; qa writes the check; devops adds it to CI; review.
3. CAL-081 as in decision 8. Number release in production also needs CAL-069. CAL-069 no longer needs to give `core` a Stripe key for deletion, only for the invoice list in the export.

### Decisions for Kavinda
None of L1 to L8 is settled here. L1, L2, L5 and L6 use the default only where it keeps data: opt-outs, consent phones, invoices, ledger, card and logs are not touched.

| Question | If there is no answer |
|---|---|
| May Part 1 erase transcripts, summaries and lead notes for good (L3, L4)? Criterion 2 says so and today's code intends to | Leave them, drop them from criterion 2, and erase in Part 2 |
| While a deletion is unfinished, everyone in the organisation is locked out except an admin on the data page. Agreed? | Yes: it is what guarantees nothing restarts |
| Refund a payment taken at checkout just before deletion? | No automatic refund; an operator decides from the audit row |
| Release numbers of *all* cancelled customers, as the code intended? | No, only deleted organisations. A released number can't be recovered |

### Follow-ups to file (not in this item)
- **Cancelled customers keep their number, and we keep paying for it:** the broken release call above. Needs a product decision.
- **Export reads the Stripe key from the environment** and returns Stripe's error text (`privacy.ts:154-173`). Move the invoice list to billing-service, with Part 2.
- **`paymentFailed` and `org_suspended_anomaly` emails never send:** notification-service has no such templates.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 architect: technical plan added
- 2026-12-25 main session: approved by Kavinda (D-011); shared/ part done (9f9e0ee)
- 2026-12-25 backend-dev: calling-service done (5c3a79e)
- 2026-12-25 backend-dev: billing-service done (dc53a6b)
- 2026-12-25 backend-dev: notification-service done (8339185)
- 2026-12-25 backend-dev: campaign-service done (0b2ea87)
- 2026-12-25 backend-dev: lead-service done (3d00f5b)
- 2026-12-25 backend-dev: crm-service done (d11397d)
- 2026-12-25 qa: part A, shared checks, 402 in every tenant service and calling-service tests (443e471)
- 2026-12-25 qa: part B, billing, notification, campaign, lead and crm tests; email and log gaps pinned with it.fails (eaee195)
- 2026-12-25 fixed the gaps qa pinned: `/api/me` writes, automation, marketing and cold sends (nothing sent or stored), error objects and a phone number in logs.
- 2026-12-25 security review of PR 1: PASS WITH NOTES. Findings 1, 2, 3, 5 and 6 must be fixed in PR 2, before anything can set the mark.
- 2026-12-25 frontend-dev: PR 2 data page done (a91f127)
- 2026-12-25 backend-dev: PR 2 crm-service done (282b9b4)
- 2026-12-25 qa: PR 2 check (`tests/integration/org-deletion.check.mjs`, plan test 7 without the worker calls, tests 8 and 9). In CI, build the services before copying the Prisma client into `shared/dist`: crm and lead do not typecheck against it
- 2026-12-25 fixed qa's PR 2 findings. The export crashed `core` at about 10,000 rows of each kind (and would have crashed the frontend, 256 MB, next). Both now stream it: `services/orgExport.ts` reads 250 rows at a time, and `settings/data/export/route.ts` replaces the Server Action. Checked with 100,000 contacts, leads, calls and emails (537 MB file): complete, crm-service peaked at 151 MB and the frontend at 175 MB, about 9 s. A failure halfway is a failed download. A repeated late erase no longer rewrites `updatedAt`; a rate-limited request says so.
- Known limit: Caddy ends any response after 6 minutes (`write 6m`, CAL-122; 120 s before). A slower export is a failed download; a slower deletion finishes on the server, and the page says to reload and check.
