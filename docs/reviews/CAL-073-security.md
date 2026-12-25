# CAL-073 — security review

Branch `cal-073-vendor-keys` vs `origin/main` (712e2fe..7b7e3df; code and tests 5320cb7). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-073-vendor-key-caching.md`. Origin: `docs/reviews/CAL-062-security.md` finding 7.

**Verdict:** PASS WITH NOTES (third check, 0e56e34). Everything that blocked the merge is fixed. The notes are in the backlog.
Earlier checks: 7b7e3df FAIL (findings 1 and 4), 616b476 FAIL (R1 and R2). The sections below describe the code as it was at each check.

## Verified independently
I ran the built code of billing, calling and lead, and the old code beside it, with fake keys. The secret store code and vendor libraries were real. The database was faked, and all vendor requests went to a local server.

- **Key reads, for Stripe, Vapi, Places and Gemini.** After a failed read, an empty key or a missing key, nothing was sent and the next use worked. The old Stripe client never recovered.
- **Rotation.** The old key was used for under 60 seconds, then the new one. During a slow read after a rotation, 20 parallel requests made one database read and all used the new key. When a later read failed, the
  request failed and the old key was not used.
- **Access log.** Success and each kind of failure were recorded. By design, there is at most one row per service, key and outcome every 10 minutes in each process, not one per use (`shared/src/secrets/audit.ts`).
- **Vapi errors.** For 401, 404, 500 and a dropped connection, the old error held the key. The new one doesn't, in the object, as JSON, in our logs or in the trace.
- **Repeats and skips.** Old and new sent the same number of requests in every case. The breaker still opens after 5 failures and lets one through after 30 seconds. Failed key reads don't count towards it,
  as before. Releasing a number still treats 404 as success. Stripe still retries twice with the same idempotency key.
- **Callers of `vapiClient.ts` (read).** `vapi.ts`, `numberProvisioner.ts`, and through them the internal routes, demo route and numbers worker. They use only `name`, `code` and `message`; none reads `response` or `status`.
- **Stripe webhook.** 12 cases, old and new: valid, no signature, wrong secret, changed body, stale, wrong content type, bad JSON, database failure, key store down and back, and new and old secret after a
  rotation. Status codes and processing are identical (200, 400, 500), so Stripe's retries are too. Only the text changed.
- **Frontend (read).** It shows `error` as text and uses no Stripe error code. Card declines and "requires authentication" keep their text, and `code` on top-up. 3-D Secure runs in the browser with Stripe's own library.
- **Tests.** billing 39, calling 113, lead 49 and the new root test (2) pass.
- **Scope.** No migration, committed file under `shared/src/prisma/`, dependency, frontend or CLAUDE.md §7 file. No query changed.

## Added by this change
**1. Medium: a customer who has been charged can be told to try again. Fix before merge.** `services/billing-service/src/services/stripe.ts:38`, used at `services/billing-service/src/routes/billing.ts:318`.
The top-up charges the card, then adds the credit. If adding the credit fails, the answer is now "The payment provider could not process this request. Please try again." In my run the card was
charged, no credit was added, and the retry sent a second charge with a different idempotency key. A dropped connection to Stripe gives the same message when the outcome is unknown.
The missing protection is older, but the old text didn't ask for a retry. Fix here: for top-up, say that we couldn't confirm the payment and to check the balance or contact support before trying again.
New backlog item, before go-live: an idempotency key for each top-up, and credit added from Stripe's webhook.

**2. Low: the new test misses most ways to keep a key.** `tests/no-kept-vendor-keys.test.ts:9`. It caught 1 of 15 realistic lines. It missed `export let cachedKey`, `let genAI`, `const stripe = new Stripe(key)`, a `Map` of
clients and class fields. It also misses two that exist: `_resend` in `emailCampaignWorker.ts:32` (CAL-074) and this change's own `current` in `stripe.ts:5`, which is safe.
It wrongly flags names such as `keyCount` and `modelVersion`. Criterion 5 is only partly met. Fix, can follow with CAL-074: look for vendor clients created or stored outside a function, with a reviewed list of exceptions.

**3. Low: a missing or unreadable key now affects running campaigns at once (read, not run).** The plan accepts that calls fail. But the call is counted against the quota before the key is read
(`services/calling-service/src/services/vapi.ts:303`), and the campaign worker marks each lead `FAILED` and moves on (`services/campaign-service/src/workers/campaignWorker.ts:329`), so one bad
key can use up a whole campaign. No call repeats. Before, this needed a restart. Add to CAL-081: pause the campaign instead.

## Older problems
**4. Medium: billing logs part of the Stripe key and card holders' details. Fix in this branch.** `services/billing-service/src/routes/billing.ts:203,246,315` log the whole Stripe error. With a rejected key, the log
held `sk_live_****************wxyz`. That breaks CLAUDE.md rule 2, which bans logging keys and doesn't accept masked ones. With a declined card, it held the holder's name and email and the payment's client secret.
It is older, but this branch edits the next line of each handler and exists to keep keys out of errors. Log only `type`, `code`, `statusCode` and `requestId`.
The same applies to `services/crm-service/src/routes/privacy.ts:255`, and to Stripe's message in `services/billing-service/src/services/stripe.ts:248,297`. Line 300 also returns it to other services.

**5. Medium: Google's error text can put a whole key in the logs.** `services/lead-service/src/services/places.ts:76-77`, `gemini.ts:89,146,197`, and the other Gemini files changed here, which log `err.message`.
For a suspended key, Google's text is, as far as I know, `Consumer 'api_key:<the key>' has been suspended`. With that text, the Places log line held the whole key, and so did both the Places and Gemini errors, which
`services/lead-service/src/routes/internal.ts:105,246` log. Customers get a fixed message. New backlog item, before go-live: log the status and a fixed reason.

**6. Low: Sentry gets Stripe's text.** `/checkout` and `/portal` have no `catch`, so the error goes to Sentry (`shared/src/observability/sentry.ts:95`). In my run the event held `sk_live_****************wxyz`, but not the whole key.
Remove it before sending; can go with finding 5.

## Not verified
- Real Stripe, Vapi, Google or Sentry services, a real database, Redis, Docker or the bundles.
- Gemini in calling, campaign and notification: read only. They have the same change as lead.
- The frontend was read, not built. I did not run the campaign, notification or crm tests, or the full suite.

## Summary for the human
The main fix works: a failed key read no longer breaks billing until a restart, a new key takes effect within a minute, and Vapi errors no longer carry the key. No call, purchase or charge repeats by itself, and
the Stripe webhook behaves as before. Two small fixes are needed before merging. The new message can tell a customer who has already been charged to try again, which charges them twice. Billing also still logs
part of the Stripe key and card holders' details when a payment fails. The rest can go to the backlog; the top-up protection and Google's error text should be done before go-live.

## Re-review, 2026-12-25 (616b476 and 5db763f)
**Verdict:** FAIL, until R1 and R2 are fixed. They are two log lines and one sentence. Findings 1 and 4 are otherwise fixed.

**R1. Medium, rest of finding 4: two Stripe errors are still logged whole.** Both logged `sk_live_****wxyz` in my run with a rejected key. Pass each error through `stripeErrorForLog`, and test both.
- `services/billing-service/src/routes/billing.ts:444-447`: the webhook, when attaching metered items fails.
- `services/billing-service/src/workers/dunningWorker.ts:89-92`: when cancelling a subscription fails.

**R2. Medium, rest of finding 1: "check your balance" can still lead to a second charge.** `services/billing-service/src/routes/billing.ts:323`. If the charge worked but the credit wasn't saved, the balance is unchanged, so the customer would
think nothing was charged. My first review suggested this wording, and it was wrong. Say: "We couldn't confirm this payment, and your card may have been charged. Contact support before you try again."

**R3. Low: backlog rows.**
- **CAL-081** doesn't mention finding 3; its row is unchanged. Add it: pause the campaign when the Vapi key can't be read.
- **CAL-092:** add that `reportUsage` still throws Stripe's text when looking up the metered item (`services/billing-service/src/services/stripe.ts:198-199`, run). It isn't in our logs or the answer, but it can reach Sentry, and
  Redis as the failed job's reason (both read, not run).
- **CAL-091** is accurate.

### Answers
- **Does a card error prove nothing was charged?** Yes, in this route. Only the charge request can raise one, before any credit is added, and the library's own retries reuse one idempotency key. This rests on reading and on how
  Stripe documents card errors; I didn't test against Stripe.
- **Are setup-intent and payment-method safe to retry?** Yes, neither charges. A retry can at worst create a spare setup intent or an unused Stripe customer. In onboarding, a failed payment-method step stops before the charge.
- **Does any caller use the old `reportUsage` reason?** No. The hourly worker only counts failures, and `coldEmailBilling.ts` reads only the status, which is still 409.
- **Is the new test real?** Yes. It runs the real top-up route with a fake Stripe client, database and login. On the code before the fix, 4 of its 5 tests fail; the fifth checks the card-decline text, which didn't change.
- **Tests.** billing 44 and crm 68 pass. No migration, `shared/` or protected file changed.

### Summary for the human
Nearly done. A failed top-up no longer simply says "try again", and most billing logs no longer hold key fragments or card holders' details. Two log lines were missed, and the new message should send customers to
support rather than to their balance, which can look as if no payment was taken. After those small fixes this can merge.

## Third check, 2026-12-25 (0e56e34 and 896d99d)
**Verdict:** PASS WITH NOTES.

- **R1 fixed.** The webhook's metered-item error, the dunning cancellation and the dunning worker's outer catch log only the kind of error.
- **Other raw errors in `billing-service`.** I read every place that logs or returns one. None can receive an error from a Stripe request. They come from the database, Redis, the secret store or requests to our own services.
  One comes from Stripe's library: `services/billing-service/src/routes/billing.ts:337` logs the message of a failed signature check. That check runs locally, and its messages hold neither key nor signing secret.
- **R2 fixed.** After an unconfirmed payment, the customer is told the card may have been charged and to contact support before trying again.
- **R3 done.** CAL-092 covers `reportUsage`. The CAL-081 plan covers pausing the campaign when the Vapi key can't be read (d28af14, on that item's branch, so it must be merged with it).
- **Tests.** billing 46 pass. On the code before this fix, both tests in `stripeErrorLogs.test.ts` and the two tests of the new wording fail.
- **Scope.** Only billing code and tests, the backlog, the plan and this review changed.

**Left for the backlog, before go-live:** CAL-091 (a repeated top-up still charges again; only the message protects the customer now), CAL-092 (Google's error text, Sentry, `reportUsage`, the wider test) and CAL-081 (finding 3).

### Summary for the human
CAL-073 is safe to merge. A new vendor key takes effect within a minute without a restart, one failed read no longer breaks billing, and our billing logs no longer hold parts of the Stripe key or card holders'
details. A customer whose payment can't be confirmed is sent to support instead of being invited to pay again. Before go-live, do CAL-091, so that a repeated top-up can't charge twice, and CAL-092.
