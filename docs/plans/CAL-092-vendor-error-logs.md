# CAL-092 — Vendor error text stays out of logs, Sentry and failed jobs

needs-approval: no (backlog order) · type: security · owner: backend-dev / qa · services: billing, calling, campaign, lead, notification

## Spec

**Problem** (`docs/reviews/CAL-073-security.md`, findings 2, 5, 6 and re-review R3).
- Google's error text can hold the whole API key. Places and Gemini failures were logged with it.
- Gemini errors, and unreadable answers, can also quote the model's text about a customer.
- A failed checkout or portal gave Sentry Stripe's text. A failed metered item lookup in `reportUsage` also made it the failed job's reason in Redis.
- `tests/no-kept-vendor-keys.test.ts` missed most ways of keeping a key.

**Acceptance criteria**
1. No text, URL, request settings or error object from Places, Gemini or Stripe reaches a log, Sentry, a response, a stored row or a failed job from the files below.
2. The status, the code and a fixed reason are logged.
3. Retries, circuit breakers, status codes and quota handling don't change.
4. The kept-key test finds the forms the review lists, with a sample for each, and raises no false alarm.

**Out of scope.** `billing-service/src/routes/billing.ts`, Google Calendar and Postmaster, Vapi, moving keys off `process.env` (CAL-074).

## Technical plan

- `describeVendorError` in each Google-using service (`src/lib/vendorError.ts`, four copies): name, status, code, fixed reason.
  Lead also throws a replacement error, with no `cause`. `shared/` is not changed.
- `stripe.ts`: checkout, portal and the item lookup log with `stripeErrorForLog` and throw a new error with type, code, status and request ID.
- Both `validateApiKeys.ts`: the Gemini key goes in the `x-goog-api-key` header, not the URL.
- The kept-key test reads the syntax tree with `typescript`, already used by `tests/crash-guard.test.ts`.
  Kept keys it finds and that are not fixed are listed in `STILL_KEPT`, apart from the reviewed exceptions.

No schema or dependency change. Rollback: revert.

## Log
- 2026-12-25 backend-dev: plan written and implemented with tests; the five services and the root tests pass
