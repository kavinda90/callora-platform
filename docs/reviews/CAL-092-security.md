# CAL-092 — security review

Branch `cal-092-vendor-error-logs` vs `origin/main` (dd3c710..224b06e; code and tests 615412a). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-092-vendor-error-logs.md`. Origin: `docs/reviews/CAL-073-security.md` findings 2, 5, 6 and R3.

**Verdict:** PASS WITH NOTES. The files this branch changes no longer leak vendor error text. Its own problems are all Low. Correct finding 2 before merging, because it is a wrong statement that asks for a file in use to be deleted.
The most serious finding, 5, is older: Sentry receives customers' login tokens and request bodies. Fix it before Sentry is switched on.

## Verified independently
I ran the old and new code side by side with fake keys. The axios, Gemini, Stripe and Sentry libraries were real. The database was faked and vendor answers came from a local server, except for the mistake described under "Not verified".

- **Places and Gemini in lead.** 13 cases: wrong, suspended, missing and malformed key, bad request, rate limit, 500, dropped connection, unreadable answer, blocked answer, model text that isn't JSON, and two odd error shapes.
  The old code leaked the key or customer text in 9 of them. The new code leaked in none, in the log or the thrown error, hidden properties and `cause` included.
- **Reply classification in notification.** The old code leaked in all three cases I ran (malformed key, suspended key, model text), the new code in none. The other changed Gemini files have the same one-line change and were read.
- **Checkout, portal and `reportUsage`.** The old code sent the key and customer email to Sentry and into the failed job's reason. The new code sent neither. Answers are the same fixed 500.
- **Behaviour.** The number of requests is the same in every case, Stripe's own retries included. The Places breaker still opens after 5 failures. `VendorUnavailableError` and `QuotaExceededError` still pass through unchanged.
  The `/internal/scrape` and `/internal/qualify` routes check only error names and classes. `callCompletedWorker` and `campaigns.ts` use only the HTTP status. The hourly usage worker fails as before. No caller reads the old text.
- **Sentry grouping.** The type was already `Error`. The title is now fixed text with Stripe's error type and status, and each operation keeps its own stack line.
- **Gemini key header.** `x-goog-api-key` is right. Google's Gemini API reference and its general API key page both show it, and the Gemini library already uses it.
- **Tests.** billing 107, calling 265, campaign 47, lead 61, notification 738 and the kept-key test 30 pass. The five services typecheck. On the old code, 22 of the 23 new `vendorErrorText` tests fail; the other covers something already fixed.
- **Scope.** No migration, dependency, `shared/`, frontend or CLAUDE.md §7 file changed. No query changed.

## Added by this change
**1. Low: the log no longer shows that a key is wrong or missing.** `services/lead-service/src/lib/vendorError.ts:27-35` and its three copies.
An outage is still recognisable for Places (`ECONNRESET` or a 5xx). But a wrong key and a bad request both log `status 400, request rejected`, assuming Google answers a wrong key with 400; its documents name the reason, not the status.
For Gemini, a missing key, a malformed key, a blocked answer and a dropped connection all log `request failed`. The old text told them apart.
Fix, can follow: log Google's own reason, for example `API_KEY_INVALID`, if it is on a fixed list. It is in `errorDetails[].reason` for Gemini and `error.details[].reason` for Places. Give "key not configured" its own reason.

**2. Low: `postmaster.ts` is described as unused, but it is in use. Fix before merge.** `tests/no-kept-vendor-keys.test.ts:163` and `docs/backlog.md:34` (CAL-074), which says to delete unused files.
`services/notification-service/src/workers/coldWarmupWorker.ts:19` imports it, and that daily job uses it to slow down or pause sending domains with a poor reputation. Deleting it would break the build, and removing the import too would remove that protection.
Fix: correct both texts and take the file off the deletion list. `vapiProvisioning.ts` and both `validateApiKeys.ts` files are indeed unused.

**3. Low: the helper trusts the shape of `name` and `code`, not their value.** `services/lead-service/src/lib/vendorError.ts:19-20` and its copies.
A normal Google key can't pass as a code, which allows no lower case. It passes as a name only if all its characters are letters, roughly 1 key in 1,500. An all-capitals secret passes as a code, and any whole number passes as a status.
An error whose property throws when read makes the helper throw that error. None of the real libraries produced any of these, so I found no leak today. Fix with CAL-113: use fixed lists for names and codes, accept status 100 to 599, and read properties safely, as `describeError` in `shared/` does.

**4. Low: the kept-key test is better, but can still give false comfort.** `tests/no-kept-vendor-keys.test.ts`. It finds every form it lists, but missed 17 of 19 further ones I tried. The likeliest are:
- a key, not a client, stored under a neutral name: `held = await getSecret(...)`
- a client passed through a local variable, or stored in an object's property
- `const { VAPI_PRIVATE_KEY } = process.env`, `export default new Stripe(k)`, a renamed import, and an axios client created with the key inside a function

It reads only `services/`, not `shared/` or `bundles/`. I searched by hand and found no kept vendor key it misses today.
`ALLOWED` isn't fully honest: crm's `_stripe` (`:146`) is listed as reviewed and allowed, but it is an open CAL-074 problem and belongs in `STILL_KEPT`. The other `ALLOWED` entries are right, and so is `STILL_KEPT` apart from finding 2.
Fix with CAL-074: move that entry, add the first three forms, and say in the file what the test can't see.

## Older problems
**5. High, before Sentry is switched on: Sentry receives customers' login tokens and request bodies.** `shared/src/observability/sentry.ts:32-47`; `services/api-gateway/src/observability.ts` sets Sentry up separately.
In my run, each event from checkout, portal and usage reporting held the request's whole `Authorization: Bearer` token. A password I added to the checkout body arrived as well. This comes from Sentry's default settings and applies to failed requests and to the 5% of requests that are sampled.
Every service that uses the shared setup is affected, so sampled logins would send passwords (read, not run on auth). Anyone who can read Sentry could act as a customer until the token expires. No compose file sets `SENTRY_DSN` today.
Fix: remove headers, cookies and bodies in `beforeSend` and `beforeSendTransaction`, in both setups, with a test. New backlog item.

**6. Medium: a malformed Resend key is stored in full.** `services/notification-service/src/lib/resendClient.ts:47`. If the saved key has a line break inside it, `fetch` throws `Headers.append: "Bearer <the key>" is an invalid header value` (run).
`workers/coldSendWorker.ts:329` stores that text on the send and throws it, so it reaches the failed job in Redis and the admin page for failed jobs (`services/platform-service/src/routes/dlq.ts:57`). `workers/coldSendAdhoc.ts:287` stores it too (these steps read).
Saving a key doesn't check for this (`services/platform-service/src/routes/secrets.ts:63`). Fix: refuse keys with spaces or line breaks when they are saved, and store only a status and a fixed reason. New backlog item, before cold email goes live.

**7. Low: other vendors' text is still logged, stored or shown.** None is in the backlog except the calendar one. One item can cover them.

| Where | What happens |
|---|---|
| Resend: `coldSendWorker.ts:327`, `coldSendAdhoc.ts:286`, `emailCampaignWorker.ts:215,235` | Resend's message, which can hold the recipient's address, is stored. The first also puts it in the failed job |
| Resend: `routes/coldEmailDomains.ts:136`, `routes/coldEmailAdmin.ts:140` | Resend's whole error body is returned |
| GHL: `crm-service/src/services/ghlClient.ts:78,121,219,241,288,361` | 200 characters of GHL's answer are thrown or stored. `ghlSync.ts` stores and logs them, and the customer's own integration page shows them |
| Vapi: `calling-service/src/services/vapiClient.ts:90` | If a purchase answers without a number, the whole answer is logged, thrown into the job and returned to the admin page (run) |
| SMTP: `notification-service/src/lib/email.ts:48,171` | The recipient's address, the subject and the mail server's error are logged or stored |
| Postmaster: `notification-service/src/lib/postmaster.ts:45` | If the saved service account isn't valid JSON, the parser's message is logged. It can quote a few characters of it |
| Google Calendar and Outlook: `calling-service/src/services/calendarSync.ts:187` | Already filed as CAL-113 |

I found no other place where Google's or Stripe's text gets out. The other Vapi errors carry only axios's fixed text, and nothing calls Twilio directly.

**8. Low: one failed lookup stops the hourly usage report for everyone after it.** `services/billing-service/src/services/stripe.ts:250-254`, called from `workers/usageReporterWorker.ts:88,136`. The error ends the whole job, so later organisations aren't reported that hour. Call minutes and leads catch up
the next hour, but that hour's number rental may never be billed. The behaviour is unchanged by this branch. Fix: return `{ ok: false }`, as for a failed usage record. New backlog item.

## Not verified
- **My mistake: the real Stripe was contacted.** In my first billing run the redirect to the local server failed, and up to 14 read requests for a made-up subscription (`sub_1`) went to Stripe with a fake key. Stripe refused the key. No real key or customer data was sent.
  I then blocked all outside connections in the test process and repeated the run; the results above are from the repeat.
- Real Google, Resend, Vapi, GHL or Sentry services, a real database, Redis or the bundles. The suspended-key text in my runs is the one quoted in the CAL-073 review, not one confirmed by Google.
- The full root test suite, the crm tests and the frontend.

## Summary for the human
This branch does what it set out to do: errors from Google and Stripe no longer put a key or customer details into our logs, Sentry or failed jobs, and calls, retries and billing behave as before. It can merge once the note that wrongly
calls the Postmaster file unused is corrected in the test and in the backlog. The price is that logs say less about why Google refused a request, which is worth improving soon. Separately, and not caused by this branch, Sentry would receive
customers' login tokens and possibly passwords, so keep it off until that is fixed. A badly pasted Resend key could also be stored in full, which should be fixed before cold email goes live.
