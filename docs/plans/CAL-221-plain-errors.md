# CAL-221: error answers and logs without the error's own text

An error from the database or a vendor can quote a query, a customer's data or an API key.

## Change
- `serverError(res, err)` in `shared/src/observability/wire.ts` answers 500 with `{"error":"Internal server error"}`, as the final handler does, and logs and counts the error's name, code and route. It replaces about 75 answers that held `err.message` in analytics, auth, billing, calling, campaign, crm, lead and notification.
- `describeVendorError` moved from four copies in the services to `shared/src/observability/vendorError.ts`. It holds what each copy had: the mail server's answer code and Google's reason for a wrong key. About 25 log lines that wrote a whole error use it.
- A number purchase that answers without a number no longer puts Vapi's answer in the error. A failed test email stores a fixed reason.
- Unchanged: Callora's own sentences (quota, consent, do-not-call, no number, Stripe's decline text for the card's owner, what is wrong with an uploaded CSV file).

`tests/server-errors.test.ts` fails when a service answers with an error's text or logs a whole error again. Test mocks of `@callora/shared` now start from the shared stand-in, so a new helper doesn't break them.

## Left (stays in CAL-221)
Clear the stored `errorMessage` and `syncError` texts once before go-live; a "Connect again" button for GoHighLevel that keeps the field mapping; the development gateway's own logs.

## Deploy
All three bundles. No migration.
