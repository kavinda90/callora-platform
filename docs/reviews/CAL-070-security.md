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
