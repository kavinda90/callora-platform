# CAL-100, CAL-104, CAL-105, CAL-115 — security review

Commit `79e6d34` on `cal-100-small-fixes`, against `f5a8693`. Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-100-small-fixes.md`

**Verdict:** PASS WITH NOTES

Nothing has to be fixed before merging. All four parts do what they say, and no query left its organisation. No migration, dependency or off-limits file changed. *Run* means I ran it in a copy, *read* means I only read the code.

## Before merging

Nothing.

## Before go-live

**1. Medium, older: the demo page gives up after 15 seconds, so it can't show how a longer call ended.** `frontend/src/lib/api.ts:25`, `services/calling-service/src/routes/demo.ts:140`. *Read;* the same request options gave up in a small test.
`/demo/call` answers only when the call is over, and sends nothing before that. `fetchWithAuth` drops a request after 15 silent seconds.
*Scenario:* a customer makes a demo call of one minute. After 15 seconds the page shows an error, they press the button again, and the person is called twice. CAL-100's result, which comes after more than six minutes of polling, is saved but never reaches the page.
*Fix:* answer as soon as the call has started and let the page ask for the result. A longer time limit for this request alone also has to get past Caddy's limit of 120 seconds.

**2. Low, older: two more keys would be logged if they contain a line break.** `services/calling-service/src/services/numberReputation.ts:59` and `:81`. *Run:* the error of `fetch` quotes the whole header value. *Read:* both places log `err.message`.
`HIYA_API_KEY` and `FREECALLERREGISTRY_API_KEY` aren't on the admin page, so they only come from the environment and the new check never sees them. The scan runs daily.
*Fix:* log `describeVendorError(err)` as the Gemini code does. Only then set those keys.

## Later

**3. Low, new: a Resend key with a line break or space at its end worked and is now refused.** `services/notification-service/src/lib/resendClient.ts:83`. *Run:* `fetch` accepts `"Bearer K\n"`, because it removes white space at the end.
The Resend key isn't on the admin page either, so nothing trims it. *Scenario:* the key is read from a file or AWS with a final line break. Every email then counts as "not sent, try later", without a log line that names the key. *Fix:* `apiKey.trim()` before the check, and log a fixed text when it is refused.

**4. Low: some parts can be undone without a test noticing.** *Run.*
- `demo.ts:191`: the time-out written without `status: "IN_PROGRESS"`. That condition protects a result the webhook saves at that very moment, which is the point of CAL-100.
- `emailMarketing.ts`: `deletedAt: null` for a test email (509), adding, importing, listing and removing list members (788, 859, 890, 928), lists given to a campaign (113, 211) and templates given to an automation (1118). The four after a status change (375, 414, 434, 459) don't matter.
- `apiUrl.ts:8`: the comparison of the origin. The path check already refuses every case I tried; keep both.
- Nothing checks that `fetchWithAuth`, `platformFetch` and the list import use `apiUrl`.

**5. Low: a campaign still shows a deleted list.** `services/notification-service/src/routes/emailMarketing.ts:176`. *Read.* `GET /campaigns/:id` includes its lists without `deletedAt: null`. Sending leaves deleted lists out, so nobody is emailed.

**6. Low, display: a call that timed out shows 300 seconds** in the answer, while the saved row now has 0. `services/calling-service/src/services/vapi.ts:501`. *Read.*

## The questions asked

1. **CAL-104: tight.** *Run* with 29 combinations.
   - Dots, `%2e%2e`, backslashes, tabs and line breaks, `@host` and `:80@host` are refused.
   - `..%2f..%2f`, `%252e` and `..%5c` stay as text inside `/api`. *Read:* the gateway passes them on undecoded, and services use the ID only in database queries.
   - A base with a port, a longer path or a final slash works as before. An empty path or one that starts with `?` is refused; nobody uses these.
   - A path can still reach another route inside `/api`, with the same person's rights, which they have anyway.
   - Other `fetch` calls have fixed paths, or the organisation's ID from the session, encoded. `ConcurrencyEditor.tsx` runs in the browser with IDs from the server.
2. **CAL-100: correct.** *Read, partly run.*
   - The webhook skips its own follow-up for demo calls, so nothing is qualified twice. Only a `COMPLETED` call with a transcript is qualified; `NO_ANSWER` and `VOICEMAIL` are shown as they are.
   - A deleted organisation is checked before the saved result is read and again before Gemini. A blocked one is treated as before.
   - If the webhook comes after the time-out, it replaces "failed" with the real result.
   - No other route sets a campaign's name: there is no rename, the import doesn't touch it, and a template's name gets " (template)" added. Names with invisible or look-alike characters are allowed but harmless, because the app compares the exact name.
3. **CAL-105: nothing breaks.** *Read.* Unsubscribing, Resend's events, the customer's deletion and the sweeps don't use these routes, and the data export doesn't contain these tables. The delivery worker already refuses a deleted webhook. A sent campaign can't be deleted; a paused one can, and its statistics then disappear from view.
4. **CAL-115: correct.** *Run, except the audit row (read).*
   - The value isn't repeated in an answer, and the audit row holds only the key's name.
   - No real vendor key has a space. A mail password that really starts or ends with a space would be changed, and a webhook secret with a space inside is refused with a clear message.
   - With a line break in the key, the errors of Stripe and SMTP don't quote it. axios (Vapi, Places) keeps it in the error's request data, which `VapiError` and `vendorFailure` drop. Gemini's error quotes it, but the code logs only fixed fields. The exceptions are in finding 2.
5. **Tests:** see finding 4. The other parts are noticed when undone.

## What I ran

In a copy, now removed: the tests of calling- (882), campaign- (421), crm- (285), notification- (2,006) and platform-service (86), all with exit code 0; `tests/frontend-api-url.test.ts`; 43 changes to the code, one at a time; and scripts for paths and vendor errors, with no outside host asked.
Not run: the whole root test suite, any typecheck, the frontend's lint and build (its packages aren't installed here), anything with Postgres or Redis, and no real vendor.

## Summary for the human

This can be merged. The demo page's limit of 15 seconds is the thing to fix before customers use demo calls: it hides the result this change saves, and invites a second call to the same person.

## After the review (main session)
- 1: filed as CAL-208, before go-live.
- 2: fixed. Both places log only the error's name.
- 3: fixed. The key is trimmed before the check, with a test.
- 4: accepted for now: the conditions stay, and the tests don't notice each one.
- 5 and 6: accepted, display only.
