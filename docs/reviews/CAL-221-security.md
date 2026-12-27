# CAL-221 security review: answers and logs without an error's own text

Branch `cal-221-plain-errors` (PR #128), commit af1e1d9 against `cal-058-weak-secrets`. Reviewer: security-reviewer, 2026-12-27.

**Verdict:** PASS WITH NOTES. The change adds no leak and no call or email can be repeated because of it. Some older log lines still hold an error's text, and the new test doesn't see them (findings 1 to 3).

*Run* means the tests, or tests in a temporary copy with single lines changed. *Read* means by reading only. No vendor and no database were used.

## Findings

### 1. Low, older line, missed here: a parser error can log part of a stored key
`services/notification-service/src/lib/postmaster.ts:45` logs the message of a failed `JSON.parse` of the Google Postmaster service account. Node 22, also used in production, quotes some characters around the error in that message (*run*, with a made-up value). If the secret is saved in a wrong format, a piece of it reaches the logs. This is the only remaining place found where the text can come from a secret.
*Fix:* `describeVendorError(err)`. Fix this one before merging or right after.

### 2. Low, older lines, missed here: whole errors and database texts in other log lines
*Read.* The plan's goal isn't fully reached. Still there:
- The whole error: `services/campaign-service/src/lib/queue.ts:41`, `services/platform-service/src/risk/signupRisk.ts:118`, `services/billing-service/src/workers/dunningWorker.ts:135` and `:213`. The first can hold the Redis command with its content; `dunningWorker.ts:135` can be a database error.
- The message, where a database error can arrive: `services/calling-service/src/routes/webhook.ts:103`, `services/calling-service/src/services/callResult.ts:157`, `:165` and `:183`, `services/calling-service/src/services/promptResolver.ts:162`, `services/calling-service/src/services/numberReputation.ts:194`, `services/campaign-service/src/workers/costRollupWorker.ts:95`, `cohortFunnelWorker.ts:103` and `tenantMarginWorker.ts:123` in the same folder, `services/notification-service/src/workers/coldWarmupWorker.ts:87`.
- Vapi's answer inside an error: `services/calling-service/src/services/vapiProvisioning.ts:51`, the same line that this branch fixed in `vapiClient.ts`. Nothing imports this file.

*Fix:* `describeVendorError(err)` in each; delete `vapiProvisioning.ts`.

### 3. Low, new: the source test misses common forms
`tests/server-errors.test.ts:58`. It fails when an old `err.message` answer, a template string with it or a one-line `console.error(..., err)` comes back. It still passes with `String(err)` in a 500 answer, `.send(err.message)`, `err.message` in a 400 answer, a `console.error` over several lines, and `logger.warn({ err })` (*run*, one line changed each time). That is why finding 2 went unnoticed. The plan says it fails when a service "logs a whole error again", which is more than it does.
*Fix:* also match `logger.*` with `err` or `.message`, calls over several lines, and `String(err)`; list the allowed places by file. Or correct the plan.

### 4. Low, new: some log lines no longer say what failed
`services/auth-service/src/routes/me.ts:287` and `:334`. The error is Callora's own and names the answer of calling-service (`me.ts:242`); the log now says only `Error, request failed`, without status, code or place (*run* for the helper). The same happens to a Redis refusal such as a wrong password (`ReplyError` has no code) and to a `VapiError`, whose status is in `httpStatus` (`services/calling-service/src/services/vapiClient.ts:60`); for Vapi, `vapiClient.ts` logs the status itself.
*Fix:* throw the error in `me.ts:242` with a `status` field and without the body; read `httpStatus` in `describeVendorError`; for Redis, keep the first word if it is in capitals.

### 5. Low, new: `serverError` logs less than the final handler
`shared/src/observability/wire.ts:88`. The service is always `route`, and the request ID, method and status are missing, though `guardApp` logs all of them (*run*). An error in `apiKeyAuth` (all of `/api/v1`) has no route either, because it runs before one is chosen. The stack frames still show file and line, so problems can be found, but a customer's request ID leads nowhere and the counter can't be split by service.
*Fix:* pass on `requestId`, `method`, `status: 500` and the app's name, and fall back to `baseUrl` as `noteRoute` does.

### 6. Low, new, not reachable today: a half-sent answer stays open
`shared/src/observability/wire.ts:89`. If headers are already sent, `serverError` neither ends nor closes the answer, and the client waits until its own time limit (*run*). The final handler closes it. The comment says both behave the same, and the test ends the answer itself, so it doesn't show this. No route that uses `serverError` sends its answer in parts (*read*).
*Fix:* `else if (!res.writableEnded) res.destroy();`, and drop `res.end()` from the test.

### 7. Note, new: the test stand-in allows everything
`tests/_stubs/callora-shared.ts:22-38`. Mocks that start from it now also get a quota check, block check and charge that always say yes. Before, code that newly used one of these without a mock made the test fail; now it passes silently. No assertion was removed or weakened, and in all changed mocks the test's own values come after the stand-in (*read*).
*Fix:* when a test is about quota, blocking or charging, set those helpers itself, as `closedOrg.ts` does.

## Checked, no finding
- **Answers:** no 500 answer holds an error's text any more. The remaining `message` fields in 4xx and 503 answers are Callora's own sentences, Stripe's card text for the cardholder, or the CSV parser's text about the customer's own file (*read*).
- **Stored columns:** `errorMessage`, `syncError` and the test email's `error` hold a code or a fixed reason (*read*).
- **Repeats:** the campaign worker decides by status and by fixed codes that didn't change; an unknown 500 from `/internal/call` is still "left as it is". The three callers of the spend-cap check read only the status and still refuse on a 500. Nobody reads the old `internal_error` of `billing-service/src/routes/internal.ts`, and the frontend compares no old text (*read*).
- **`serverError`:** route patterns, not real paths, so the metric labels stay bounded; no service mounts a router under a path with a parameter. An empty error or a missing route doesn't make it throw (*run*).
- **Sentences for people:** only the admin's text for a failed encryption changed, and it now says which setting to check.
- **Rules of CLAUDE.md:** no change to tenant scope, sign-in, spend caps, do-not-call, consent, signatures or off-limits files.
- **Tests:** the new test, all changed test files in calling, campaign, notification and platform, and the related files in analytics, auth, billing, crm and lead pass. All nine services and `shared` typecheck.

## Summary
The branch does what matters: customers no longer see database or vendor texts, and nothing that decides about a second call or email depended on them. It can be merged. Fix finding 1 soon, because it concerns a key, and the rest of the log lines in finding 2 before go-live, together with a wider test (finding 3) so they stay fixed. Findings 4 to 6 make faults easier to trace and can follow in the same small PR. CAL-221 should stay open until then: the backlog now lists its logs as done.

## After the review (main session)
1. Fixed: the Postmaster line logs only the error's name and code.
2. Fixed in all the places listed, and in the others that the stricter check found. `vapiProvisioning.ts`, which nothing used, is deleted.
3. The source check now reads whole calls, over several lines, and has its own tests. What it can't see is in the plan.
4. The log has the status calling-service answered with, `VapiError.httpStatus`, and Redis's code.
5. `serverError` logs the app's name, request ID, method, route and status, as the final handler does.
6. A half-sent answer is cut off, and the test no longer ends it itself.
7. Unchanged: a test of a quota, block or charge has to mock it.
