# CAL-070 PR 1 — security review

Branch `cal-070-gdpr-deletion` at ca95512 vs `origin/main` (72f7154). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-070-gdpr-deletion.md`. Decisions: D-011. "Marked" means `gdprDeletedAt` is set.

**Verdict:** PASS WITH NOTES

PR 1 can merge: nothing sets the mark yet, and organisations that aren't marked behave as before, apart from the small case in finding 4.
**Finding 1 must be fixed before PR 2 can set the mark**, because one marked organisation could stop cold email for every customer.

## Findings added by this change

### 1. Medium (High once PR 2 can set the mark): a marked organisation can stop all customers' cold email
`services/notification-service/src/workers/coldSendWorker.ts:82` returns without changing the recipient or the sequence. `coldSequenceTickWorker.ts` takes the 250 recipients that have been due longest and doesn't look at the mark. If a marked
organisation has 250 or more due recipients in a `RUNNING` sequence, every tick picks the same 250, their job ids already exist, and nobody else is reached. Before 8c54eb3 the quota refusal paused the sequence, which cleared the way.
- **Run:** 250 due recipients in one organisation, 3 newer ones in another, four ticks. First organisation marked: the other sent 0. Not marked: all 3 were sent on the second tick.
- **When it can happen:** PR 2's step 1 pauses sequences, so it takes a start or resume request that passed sign-in just before the mark, or a sequence set to `RUNNING` afterwards. Nothing then clears it.
- **Fix:** leave marked organisations out of the tick's query, or pause the sequence where the worker returns. Add this test.
- **Same shape in dunning:** `services/billing-service/src/workers/dunningWorker.ts:79` skips the row but leaves it due, and the batch is 50. Run: 50 marked rows kept another organisation's row from being processed. No code creates dunning rows
  today and step 1 cancels them, so this part is Low. Leave marked organisations out of that query too.

### 2. Low: weekly and daily Gemini jobs check the mark only once, at the start
`services/campaign-service/src/workers/scorecardWorker.ts:20` and `coachingDigestWorker.ts:124`. An organisation marked while the job runs still has its transcripts sent to Gemini (up to 500 calls), and can still get the coaching email.
- **Run (scorecards):** marked during call 1 of 5, all 5 went to Gemini. The next run sent none. Coaching: read only.
- **Fix:** check again inside the loop, as `promptShadow.ts:148` does.

### 3. Low: a failed number release is never tried again
`services/billing-service/src/routes/billing.ts:485` doesn't wait for the release and answers Stripe 200. If calling-service is down or `CALLING_SERVICE_URL` is missing (CAL-069), one line is logged and we keep paying for the number. Read only.
- **Fix:** wait for it and answer 500 on failure, for marked organisations only. Repeating is safe, because the release job does nothing for a released number.

### 4. Low: a brief database failure can end an automation run for an unmarked organisation
`services/notification-service/src/lib/email.ts:96` throws if the lookup fails, and `emailAutomationWorker.ts` then sets the run to `FAILED`, so the queue's retry does nothing.
- **Run:** one failed lookup, run `FAILED`, retry sent nothing. Other lookups in the same step already had this effect, so the added risk is small.
- **Fix:** let the job retry before the run is set to `FAILED`.

## Already there, matters for PR 2
- **5. Low: GoHighLevel can become active again.** `services/crm-service/src/services/ghlClient.ts:132` sets `ACTIVE` after every token refresh. A refresh in progress during the mark undoes step 1's `REVOKED`, and the webhook
  (`ghlPublic.ts`), which doesn't check the mark, stores contacts again until step 3. Check the mark in the webhook and in `getActiveConnection`. Read only.
- **6. Low: paused marketing campaigns loop.** `emailCampaignWorker.ts` queues a paused campaign again every 30 seconds, for ever. Step 1 pauses them, so a deleted organisation leaves a permanent loop. Return if marked. Read only.
- **7. Low: the anomaly worker** (`services/platform-service/src/risk/anomalyWorker.ts`) can still suspend a marked organisation and try to email its admin. The email template doesn't exist, and the mark still blocks access. Read only.

## What must be true before PR 2 sets the mark
1. Finding 1 is fixed. Findings 2, 3, 5 and 6 should be fixed in the same PR.
2. Step 1 stops campaigns, sequences, automations, tenant webhooks, GoHighLevel and dunning **in the same transaction as the mark**. PR 1 doesn't stop tenant webhook deliveries or GoHighLevel by itself.
3. **Work in progress can't write after the erase.** The end-of-call webhook checks the mark and then writes the transcript in a separate step (`services/calling-service/src/routes/webhook.ts:211`, `:227`), and lead scraping checks quota once and then creates leads.
   Either can land after step 3. Make those writes conditional on the mark, or repeat the erase later. Test it.
4. The deletion route refuses platform impersonation tokens. They carry `impersonatedBy` and the customer's `ADMIN` role (`services/platform-service/src/routes/impersonate.ts:66-75`), so support staff could otherwise delete a customer.
5. The cancel route is called only after the mark is committed, and a 409, 502 or timeout stops the erase.
6. PR 1 is deployed in all three bundles first, and stays deployed while any organisation is marked.
7. `CALLING_SERVICE_URL` is set for billing in production, with the internal token if calling-service uses one (CAL-069).

## What I ran
Built services with the real Prisma client on a scratch Postgres 17 with the committed migrations (pgvector parts removed). The queues and vendors were stand-ins; Stripe was the real library against a local fake server.

| Check | Result |
|---|---|
| Bad signature on a marked organisation's checkout | 400, no Stripe call |
| Checkout for a marked organisation, delivered twice | cancelled, status unchanged, one audit row |
| Checkout and "created" at the same time | both 200, one audit row |
| Audit write fails, then redelivery | 500, then 200 with the audit row |
| Stripe down, then redelivery | 500, then cancelled; no Stripe text or key in the logs |
| Unknown organisation | 500, no Stripe call, subscription still active |
| Unmarked checkout; the same with the organisation table missing, then redelivered | `ACTIVE`; 500, then `ACTIVE`. Payment not lost |
| Subscription deleted | marked: organisation status unchanged. Unmarked: `CANCELED`, as before |
| Cancel route | unmarked and unknown: the same 409, no Stripe call. Marked: 200, also when repeated, missing in Stripe or without a subscription. Stripe down: 502 |
| Spoken opt-out: marked, marked with the phone erased, unmarked | all three on the do-not-call list; no words stored for the marked ones |
| End of call | marked: status, duration and cost only. Unmarked: transcript stored; a failed lookup gives 500 and a redelivery stores it |
| Unsubscribe link of a marked organisation | 204, suppression stored |
| `/internal/send-email` | marked: skipped, or 409 when required. Platform email without an organisation: sent |
| Outreach email | marked: not sent, no send row. Unmarked: sent |

- `npm run test:all` passes. All services, `shared` and bundles typecheck.
- I removed or weakened 16 of the new checks one at a time in a scratch copy. qa's tests failed for all 16.

## What I only read
- **Paths to vendors.** I searched for every request to Vapi, Gemini, Places, Resend, SMTP, Stripe, GoHighLevel and calendars, and every caller of `meterAndCharge` and `assertWithinQuota`. Each is behind the sign-in gate, the meter or its own check, apart from
  the findings above. No send carries on after a failed mark lookup. A call or send that passed its check just before the mark still goes out, as the plan accepts.
- **Writes by users.** The status gate covers every signed-in router. `/api/me` is the only exception and is read-only when marked. API keys get 429 and Zapier tokens 401. Login, password reset and email verification still work; the retry needs login.
- **Stripe metadata.** A customer can't set `organizationId`: checkout takes it from the login, and the portal can't edit it. `client_reference_id` is used as a fallback and could be set by a customer only if someone creates a Stripe Payment Link on this
  account, so don't create any. (Stripe's behaviour is from memory.)
- **Other organisations.** DNC, consent, trial cap, spend cap and signature checks are unchanged. There is no call-hours check for follow-up and outreach calls (CAL-090), and number formats can make a spoken opt-out miss (CAL-093); neither is new.
- **Off-limits files.** No migration, deploy workflow or generated client is in the diff.

## Not checked
Real Stripe, Vapi, Resend or GoHighLevel, including whether Vapi redelivers after a 500; a real Redis; the bundles running together; the CI result on GitHub; the frontend and PR 2.

## Summary
PR 1 does what it promises: a marked organisation can't call, email, buy a number or be charged, opt-outs still get through, and a database failure doesn't lose a payment event, because Stripe sends it again. It is safe to merge because nothing sets the mark yet.
Before PR 2 ships, fix the cold email blockage in finding 1 and meet the seven conditions above. The most important of those is making sure that work already in progress can't write personal data back after the erase.

---

# CAL-070 PR 2 — security review

Branch `cal-070-part-2` at fc0c4e2 vs `origin/main`. Reviewer: security-reviewer · 2026-12-25 · Decisions: D-011 (D-012 doesn't affect this PR).

**Verdict:** PASS WITH NOTES

No path was found that erases or stops another organisation, or that lets anyone but that organisation's own admin start a deletion.
Fix finding 1 before merging if possible: it is small, and it lets one member block a deletion for good. Findings 1 to 3 must be fixed before go-live.

## PR 1 findings

| PR 1 finding | State |
|---|---|
| 1. Cold email blocked for everyone | Fixed. `coldSendWorker.ts:84` pauses the sequence, `dunningWorker.ts:79` closes the row. Tests cover both |
| 2. Mark checked only once in the Gemini jobs | Fixed. `scorecardWorker.ts:33`, `coachingDigestWorker.ts:147` and `:168`. Tests cover the scorecard loop and the organisation digest |
| 3. Failed number release never retried | **Partly fixed.** A failed request now gives 500 and Stripe delivers again. A missing `CALLING_SERVICE_URL` still gives 200: finding 4 |
| 5. GoHighLevel active again | Fixed. `ghlPublic.ts:136` checks the mark and `ghlClient.ts:127` won't revive a `REVOKED` connection. No test covers either: the two GHL test files mock `isOrgClosed` as always false |
| 6. Paused campaigns loop | Fixed. `emailCampaignWorker.ts:82`, with a test and an unmarked control |
| 7. Anomaly worker (optional) | Fixed. `anomalyWorker.ts:87` |

## Findings

### 1. Medium: any member can make the organisation impossible to delete
`services/crm-service/src/services/orgDeletion.ts:263` sets each contact's phone to `deleted:<contact id>`, and `(phone, organizationId)` is unique. `services/crm-service/src/routes/contacts.ts:47` lets any signed-in user store any text as a phone.
- **Run:** a `MEMBER` created a contact with the phone `deleted:<id of another contact>`. The admin's deletion answered 500 `GDPR_DELETE_UNFINISHED`, and so did the retry. 0 of 7 contacts were erased. The organisation was marked, so everyone
  was locked out, and nobody in it could remove the contact. Only an operator with database access could.
- **Fix:** use a random placeholder, as is already done for user emails (`'deleted:' || gen_random_uuid()`), and recognise an erased row by its pattern together with `businessName = '[DELETED]'`. Add this case to the deletion check.
  Checking phone formats in `contacts.ts` alone doesn't help with rows that already exist.

### 2. Medium: one admin can crash `core` for every customer by starting many exports at once
`services/crm-service/src/routes/privacy.ts:61` has no limit on simultaneous exports. The gateway allows 120 requests a minute per user. Each export holds 250 full transcripts at a time; they are shortened only after they are read (`orgExport.ts:51`).
- **Run:** 8,000 calls with transcripts of about 20,000 characters, crm-service alone, with the 384 MB heap `core` uses in production (container limit 512 MB). 5 at once peaked at 437 MB and 10 at 472 MB, and both finished. With 60 the process ended with
  "heap out of memory" and every download failed. With a 256 MB heap, 20 took 630 MB and 40 crashed it. `core` also runs three other services and the workers, so its real limit is lower. Memory was measured on macOS.
- This is much better than before, when a single large export crashed it.
- **Fix:** allow one export per organisation and two or three per process, and answer 429 above that. Smaller pages for `callLogs` also help.

### 3. Medium: a second Stripe subscription keeps charging after deletion (read only)
`services/billing-service/src/routes/internal.ts:118-124` cancels only the subscription id we store. Checkout doesn't refuse an organisation that already has a subscription (`routes/billing.ts:85-90`), and the webhook replaces the stored id with the new one (`:367`).
- **Scenario:** a customer on Starter buys Pro through checkout, then deletes the organisation. Pro is cancelled and the page says the subscription is cancelled. Starter stays active at Stripe and the saved card is charged at the next renewal.
  Only then does the "updated" event cancel it (`:434`). Stripe's behaviour is from memory; not run.
- **Fix:** in the cancel route, list the customer's subscriptions and cancel every one that isn't over. Separately, refuse checkout, or change the plan, when one is active.

### 4. Low: in production the phone number is never released, and nothing retries it
`services/billing-service/src/routes/billing.ts:596` returns normally if `CALLING_SERVICE_URL` is missing, and `docker-compose.compact.yml` doesn't set it for `io` (CAL-069).
- **Run:** a signed `customer.subscription.deleted` event for a marked organisation without that setting: 200, number still `ACTIVE`, one warning. We keep paying for the number, and Stripe never sends the event again.
- **Fix:** throw instead of returning, and set the variable (production setting, CAL-069). A deleted organisation that has a number but no live subscription gets no event at all, so its number stays too (plan, Part 2).

### 5. Low: the cancel route doesn't check the internal token
`services/billing-service/src/routes/internal.ts:104`. crm-service sends `x-internal-token`, but billing-service never reads it.
- **Run:** with `INTERNAL_SERVICE_TOKEN` set and no header sent, a marked organisation got 200 `{"cancelled":true}`.
- The harm is small. An unmarked organisation gets 409, so a live customer can't be cancelled, and the gateway bundle doesn't expose `/internal`. It matters only if an operator is about to call off a deletion.
- **Fix:** covered by CAL-082, which requires the token on every internal route. Add this route to its table.

### 6. Low: the data page leaves out two things
`frontend/src/app/(dashboard)/settings/data/data-page-client.tsx`
- `:52` (`NOT_YET_ERASED`): the customer's own sending domains and sender names and addresses stay, and so does the record of their Callora phone number. Neither is listed.
- `:142`: an export stops at 100,000 rows of each kind. The file says `_truncated: true`, but the page doesn't, and it tells people to export before they delete. An admin with 150,000 leads could erase 50,000 they never received.
- **Fix:** add both. The rest of the wording matches what the code erases and keeps.

### 7. Low: the deletion check can empty a local database that is in use
`tests/integration/org-deletion.check.mjs:731` accepts any `localhost` database without organisations and truncates every table.
- **Scenario:** a developer who has run `seed:plans` and `seed:admin` but hasn't registered an organisation loses the plans, admin logins and stored platform keys. The same goes for a remote database reached through a tunnel. CI isn't affected.
- **Fix:** also refuse if `Plan`, `PlatformUser` or `PlatformSecret` has rows, or require a database name kept for tests.

## Already known or already there
- **Late writes:** the second erase pass is lost if the process restarts within 15 minutes. Filed as CAL-106; needed before go-live.
- **The export holds the organisation's Zapier token** (seen in the run). The plan leaves this to Part 2.
- **Support staff signed in as a customer can export everything,** and the audit row names the customer's admin (`lib/audit.ts:27`). They can't delete. Add `impersonatedBy` to the audit row.
- `lib/audit.ts:38` logs the whole error if the export's audit row can't be written. The row holds only ids. The export's own code logs name and code only.

## What I ran
A scratch Postgres 17 with the committed migrations, the built services and the real Prisma client. No request left the machine, and everything was removed afterwards.

| Check | Result |
|---|---|
| Member of a marked organisation, export | 402 |
| Operator signed in as the customer, delete on a marked organisation; also with an empty `impersonatedBy` | 403 both times |
| API key on the privacy routes | 401 |
| Export through the real `edge` bundle, two organisations in the database | complete, no foreign rows |
| crm-service killed halfway, download through `edge` | the client gets a connection error, not a complete-looking file |
| Delete through `edge` with a wrong confirmation | 400, so the request body gets through |

## What I only read
- **`orgDeletion.ts`:** every statement filters on the organisation from the login token, directly or through its parent. Nothing is erased unless billing answers 200 with `cancelled: true`. Only the erase transaction writes `GDPR_DELETE`. A retry repeats each
  step safely. Blacklist, do-not-call, suppression, invoice and usage tables are never written, and leads with a consent or an opt-out keep their phone.
- **`authenticatePrivacy`:** used only by the privacy router. It lets in only an `ADMIN` of a marked organisation, after the shared check of signature, token version, organisation and role. Unmarked blocked organisations still get 402.
- **Export:** every entity filters on the organisation, on every page. Soft-deleted rows are included for each model that has them.
- **Export route in the frontend:** POST only, and the session cookie is `SameSite=Lax`, so another site can't start one. All redirect targets are fixed text. The token goes only to the API, never into a URL, header or error for the browser.
- **Delete action:** the typed name is compared with the API's name, not one from the browser. Only the route's own messages are shown.
- **CI:** the database is the job's own `localhost` service. The check refuses other hosts, and `deploy.yml` isn't touched.
- **Off-limits files:** no migration, deploy workflow or generated client in the diff.

## Not checked
Real Stripe, including finding 3; Caddy and the production containers, including Linux memory use; the frontend in a browser; a real Redis; the CI result on GitHub. I didn't repeat the full build, the test suite, the deletion check or the 400,000-row export,
which the main session reports as passing.

## Summary
Deletion does what it promises for the organisation that asks for it, and touches nobody else's data. Two problems showed up when run: any member can block their organisation's deletion with one oddly numbered contact, and one admin can crash the shared server
by starting dozens of exports at once. A third, found by reading, is that a customer who bought two plans could be charged once more after deleting. The first is a small fix and best made in this PR; all three should be done before real customers use this.

### After the PR 2 review (main session)

Fixed before merge, each with a test: 1 (random placeholders; the blocking contact is in the real-database check), 2 (one export per organisation, three per process, 5 minutes at most, calls read 50 at a time), 3 (every open subscription of the customer is cancelled), 4 (a missing `CALLING_SERVICE_URL` now fails the event; the setting itself is CAL-069), 6 and 7. The GoHighLevel webhook test for PR 1's finding 5 is added. Finding 5 is in CAL-082.
