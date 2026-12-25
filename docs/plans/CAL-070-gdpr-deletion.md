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

## Log
- 2026-12-25 product-owner: spec written
