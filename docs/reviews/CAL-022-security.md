# CAL-022 security review: answers without an error's own text

**Verdict: PASS WITH NOTES.** The change itself is right and can be merged. But the row isn't quite done: the log of the OAuth callbacks still says `unknown` for a database failure, and some pages of the web app still show a network error with an internal address.

Branch `cal-221-vendor-error`, commit `bda7202` (PR 227, draft), reviewed 2026-12-30 against `origin/main` (`80c36a6`).

Run: build of `shared`; type check of api-gateway and calling-service; api-gateway tests (12 pass), calling-service tests (1,831 pass), root tests (1,849 pass); the built auth-service app on this machine with an unreachable database, for sign-in and sign-up; the text of a Prisma connection error and of Node's own network errors.

Not run: the edge bundle, a real vendor, the web app in a browser. What isn't marked as run was read in the code.

## Is the old row really done?

| Place in the row | Result |
|---|---|
| Register and login | Done. With the database down, both answer 500 "Internal server error" (run) |
| Login with an empty body | Done. No body, an empty one and `{}` answer 401 "Invalid credentials"; `null` and broken JSON answer 400 "Bad request" (run) |
| Compliance, malformed cursor | Done. The cursor is used only if it is text, and a failure goes through `serverError` |
| `apiKeyAuth` | Done. A failure goes through `serverError`. The only text passed on is Callora's own about the used-up limit |
| Stripe webhook answer | Done. "Webhook Error" or "Webhook handler failed" (`services/billing-service/src/routes/billing.ts`) |
| Proxy 504 | Done, in both gateways: "Service unavailable", without address or path (`plainProxyError`) |
| OAuth callbacks' log | **Not done**, see finding 1 |

## What was checked besides

| Question | Result |
|---|---|
| Other answers of the services, 4xx included | No raw text of the database or a vendor found. What is passed on is Callora's own sentences, the validation's text about the caller's own input, the CSV parser's text about the customer's own file, and Stripe's card text, which is written for the cardholder |
| Errors that reach the final handler | "Bad request" or "Internal server error", never the text (`shared/src/observability/crashGuard.ts`) |
| Stored errors that customers can read | Codes or fixed sentences (calendar, GoHighLevel, webhook deliveries, number setup) |
| Public status page in production | For each of `edge`, `core` and `io`: state, response time, and the health answer, which is only state, name and time. No version, address or database detail |
| Status page of the development gateway | Also the version (git commit), uptime, and database and queue as "ok", "error" or "skipped". No error text |
| Tenant scope, sign-in, spend caps, do-not-call, consent, signatures, off-limits files | Not touched. A failed upload still imports nothing |

## Findings

### 1. Low: the OAuth callbacks still log `unknown` for a database failure, so the row isn't done

`services/calling-service/src/routes/callConfig.ts:50` and `:121`, `services/crm-service/src/routes/ghlPublic.ts:29` and `:89`

`failureReason` takes the first word of the message. A Prisma message starts with a line break, so nothing matches and the log says `unknown` (run with a real connection error). The old row asks for the error's name and Prisma code here. Nothing leaks.

*Scenario:* a customer connects a calendar while the database fails. The customer sees the fixed text, and the log doesn't say what went wrong. Moving the row to Done loses this point.

*Fix:* add `err: describeVendorError(err)` to both log lines, or keep this part in the backlog.

### 2. Low, older: pages of the web app show a network error's own text

`frontend/src/app/(dashboard)/contacts/page.tsx:33`, and in the same folder `contacts/[id]`, `settings/webhooks`, `settings/audit-log`, `analytics-pro`, `analytics-pro/scorecards/[id]`, `cold-email`, `cold-email/domains`, `cold-email/domains/[id]` and `cold-email/sequences/[id]`; also `frontend/src/app/actions/auth.ts:138`

These run on the server and show `err.message`. `frontend/src/lib/api.ts:68` passes on Node's network error unchanged, and its text names the internal host or address and the port (run for Node's text, read for the pages). Next.js hides the text of errors that are thrown, but not of text that a page or action returns.

*Scenario:* the edge container restarts, and a signed-in customer who opens Contacts reads an internal address. It can't be reached from outside, so the harm is small. It is the same kind of leak as this row.

*Fix:* in `rawRequest`, replace a network error with one fixed sentence. That covers all these places at once.

### 3. Low, older: the public status page passes on the whole health answer

`bundles/edge/src/index.ts:249`

Whatever `core` or `io` answer on `/health` becomes public. Today that is harmless. A field added there later, for example for operators, would be public without anyone noticing.

*Fix:* pick the fields to show, as `services/api-gateway/src/observability.ts:154` does.

## Notes, not about security

- In production the page can say "ok" while the database is down: the bundles' `/health` always answers "ok", and the page looks only at whether and how fast they answer.
- `frontend/src/app/status/page.tsx:42` adds `/api/status` to `NEXT_PUBLIC_API_URL`, which already ends in `/api` in `docker-compose.compact.yml:260`. The page then asks for `/api/api/status` and probably always says "Status check unavailable". Read, not run; check it before go-live.
- A file over 10 MB for an email list or a cold email sequence isn't caught in `emailMarketing.ts` and `coldEmailSequences.ts`. The answer is 500 "Internal server error" instead of "too large". No text leaks.

## Do the tests prove what they say?

- `statusPage.test.ts` runs the development gateway's code and checks the whole answer. It would fail with the old code.
- The production page and the upload are only checked by searching the source. Both patterns match the old lines, so the old code would fail. The same mistake written differently would pass, for example `err?.message` in `compliance.ts`, or a caught error with another name.
- `tests/server-errors.test.ts` looks at 5xx answers and logs in `services/`, except the development gateway. It doesn't look at 4xx answers, `bundles/` or `frontend/`. The 4xx answers were read for this review; nothing keeps them that way.

## Summary for the human

The public status page and a failed upload now give a short fixed answer instead of an error's technical text, and almost everything else on this old task was already fixed. Two small things are left. When connecting a calendar or GoHighLevel fails because of the database, our own log doesn't say why. And if our servers can't reach each other for a moment, some pages show signed-in customers a technical message with an internal address. Neither gives anyone access to anything. This can be merged, but the two points should be fixed or stay on the list instead of being marked as done.

## After the review (main session)

1. Fixed: both logs also give the error's name and code.
2. Fixed in `rawRequest` (`frontend/src/lib/api.ts`): one fixed sentence; the server's log gets the code.
3. Fixed: the public page shows state and response time only.
4. The web app's status page did ask for a wrong address on the live setup. It now uses the same server-side address as the other pages. Not tried in the live setup.
5. The two other points are CAL-317.

Not rechecked by the reviewer.
