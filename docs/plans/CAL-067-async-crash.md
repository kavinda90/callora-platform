# CAL-067 — One failing request no longer takes the backend down

needs-approval: no (approved in the backlog, started by Kavinda on 2026-12-25; changes error handling in every production process) · type: security · owner: architect, then backend-dev · services: all ten, the `edge`, `core` and `io` bundles, `shared/`

## Spec

**Problem.** Express 4 ignores the promise an async handler returns, and no process in the repo handles `unhandledRejection` or `uncaughtException`.
The bundles run Node 22 and the service images Node 20, so one rejected handler exits the process.
- `core`, no login: `GET /api/ghl-embed/resolve?locationId=%00` (`services/crm-service/src/routes/ghlPublic.ts:200-234`, no `try`).
- `core`, any tenant admin: `POST /api/coaching/generate` with `{}` (`services/campaign-service/src/routes/coaching.ts:77`). The app's own
  "Generate now (org-wide)" button sends `{"userId": null}`, the same path (`frontend/src/app/(dashboard)/coaching/GenerateButton.tsx:16`).
- `io`: `POST /api/billing/checkout` with no Stripe key (`services/billing-service/src/routes/billing.ts:87`).
- `io` and `edge`: Postgres stopped under load (CAL-061 review finding 1).
- A crashed bundle takes its workers and every tenant's requests with it. Docker restarts it, and repeating the request keeps it down.

**User story.** As a tenant, when someone else's request fails, or mine does, I get an error for that request only and everything else keeps working.

**Where it applies**
- **HTTP apps:** the `createApp` of nine services, `services/api-gateway/src/index.ts` (the gateway has no `app.ts`) and the three bundles.
- **Sub-apps.** `core` and `io` mount whole service apps at `/` (`bundles/core/src/index.ts:55-58`, `bundles/io/src/index.ts:69`), and `edge` does
  the same for auth and platform (`bundles/edge/src/index.ts:214-215`). `io` also mounts calling and billing routers straight onto its own app, and
  `edge` mounts auth routers that way. Protection must hold in every one of these arrangements, not only when a service runs alone.
- **Handlers Express cannot see:** an async callback inside another callback (`services/calling-service/src/routes/compliance.ts:119-131` shows
  the shape) is not covered by wrapping handlers.
- **Processes without a request:** BullMQ workers, `services/platform-service/src/worker.ts`, timers, fire-and-forget promises, startup tasks,
  Redis and Postgres connections.

**What a failed request returns**

| Case | Result |
|---|---|
| Unexpected error in a handler, middleware or mounted router | 500, one fixed generic JSON body |
| A handler or middleware already answers with its own status and body | unchanged |
| Body parser or framework error with a 4xx status (bad JSON, too large) | same status, generic body, no stack |
| Vendor or library error that carries a `status` or `statusCode` | 500, so a vendor's 401 never looks like the user's |
| Error after the response has started | connection closed, nothing appended, logged |

**Last-resort process handler** (every process, the same with or without `SENTRY_DSN`)
- Unhandled rejection: log it, count it, keep running.
- Uncaught exception: the architect decides between keeping running and a clean exit. Either way it is logged and visible in metrics, the service is
  answering again without anyone acting, and an exit is non-zero, within 10 seconds, and never hangs.
- It does not replace the request's own error response: a request must never be left waiting because only the process handler caught its error.
- Startup failures that exit today (missing signing secret, port in use) still exit.

**Safe log fields:** process or service name, kind (request, rejection, exception), request id, method, route pattern, status, error name, error
code and stack frame locations. Never the error message, the URL or query string, headers, the body, or the error object.

**Acceptance criteria**

Checked by tests in the owning `__tests__/` or in `tests/`, with Prisma, Redis and vendors mocked, unless marked *manual*. Manual steps run on the
three built bundles with a scratch Postgres and Redis.

1. In each of the ten services and three bundles, a route that rejects gets 500 with the generic body, and the next request succeeds. The test
   error carries a marker string; the marker, stack and class name are absent from the response.
2. The same holds for a rejecting async middleware (a `requireAuth` whose lookup throws where the code does not catch it), a rejecting handler in a
   router inside a mounted sub-app, a synchronous throw, and a rejection from the nested-callback shape above.
3. Each such failure writes one log line with only the safe fields (the marker appears nowhere in the log output) and raises a counter that the
   bundles expose on `/metrics`.
4. `GET /api/ghl-embed/resolve?locationId=%00` with no login, through `edge`, returns 500 (or 400 once CAL-068 adds validation), and `core` does
   not restart. This passes without any edit to `ghlPublic.ts`. A test covers the same through the crm app.
5. `POST /api/coaching/generate` by an admin with `{}`, and with `{"userId": null}`, returns 500 with the generic body, and `core` keeps
   running. No email is sent and Gemini is not called. Per-user digests behave as today.
6. (Moved with 7 to the org-wide digest follow-up, see Out of scope.)
7. (Moved.)
8. `POST /api/billing/checkout` by an admin with no Stripe key returns 500 with the generic body, and `io` keeps serving.
9. *Manual:* with load running against `edge` on routes in all three bundles, stop Postgres for 60 seconds. No process restarts
   (`process_start_time_seconds` unchanged), every request gets a response (500, 503 or an existing 4xx), and after Postgres returns the same routes
   succeed with no restart.
10. *Manual:* the same with Redis stopped. No process restarts, no request hangs longer than it does today, and queued work resumes.
11. A rejected fire-and-forget promise, a failing timer callback, a failing startup task and a failing BullMQ job each leave the process running,
    with a log line under the safe-field rule and a count. A failed job is still marked failed and retried as configured.
12. A test starts a real process with the last-resort handler and triggers an unhandled rejection and an uncaught exception. Each is logged without
    the marker; the first leaves it running; the second behaves as the architect's plan states, within the outcome above.
13. Webhooks: when processing throws, Stripe, Vapi, Resend (events and inbound) and GHL answer 5xx, never 2xx, including a throw outside the
    handler's own `try` (for example the GHL connection lookup, `ghlPublic.ts:114`). Nothing is recorded as processed. Bad or missing signatures get
    the same status and body as today.
14. Raw-body routes that receive raw bytes today still do: no parser is moved in front of them. Existing webhook tests pass unchanged.
15. Status codes and bodies that handlers and middleware set today (400, 401, 402, 403, 404, 409, 413, 429, 503) are unchanged, and auth, role,
    quota and spend-cap checks run in the same order. A request that fails a check still causes no vendor call, queue job or metering.
16. An error after headers are sent closes the connection without a second response and without crashing.
17. Proxies in `edge` and the gateway: with the upstream down the answer stays a 5xx gateway status; with the upstream killed mid-response the
    client connection ends; the proxy process stays up in both.
18. **Guard.** A test that runs in CI finds the service and bundle entry points from the file system and fails if any of them, including a newly
    added one, lacks the request and process protection. A second test adds a new router with a rejecting handler, with no per-route code, and gets
    500. Removing the protection from any one app makes the guard fail.
19. Typecheck passes and `npm run test:all` passes.

**Behaviour changes to expect**
- Requests that used to kill a process now return 500 and show up in logs and metrics.
- Bad JSON, oversize bodies and refused CORS origins keep their status, but Express's HTML error page becomes the generic JSON body.
- The "Generate now (org-wide)" button still fails, but now with an error for that user only.

**Out of scope**
- `services/crm-service/src/routes/ghlPublic.ts` (CAL-068 owns it, including `locationId` validation).
- Replacing `err.message` responses that handlers already send (CAL-022), including the Stripe webhook's.
- The cached Stripe key failure (CAL-073). Criterion 8 covers only the crash; billing may stay broken until restart.
- Raw-body routing that does not work today: Resend in the bundles (CAL-030), GHL signatures (CAL-028). Note for CAL-028: in `core` the campaign
  app's JSON parser (`services/campaign-service/src/app.ts:43`) reads GHL webhook bodies before `express.raw` sees them, and `edge` has no
  `/api/ghl-webhook` route (read, not run).
- GHL webhooks that answer 202 before processing (`ghlPublic.ts:125-170`): a later failure is logged and not retried by the vendor. Unchanged.
- **Making the org-wide coaching digest work.** Its upsert rejects a null `userId` (`coachingAnalyzer.ts:210`), so it has never worked. Fixing it
  starts weekly emails to each organisation's first admin and Gemini calls with no quota or spend-cap check (CLAUDE.md rule 4). It gets its own
  backlog item covering the fix, one row per organisation and week, no double email, and metering for per-user digests too.
- Query timeouts, new health checks, alerting rules, and an Express 5 upgrade unless the architect argues for it.

**Compliance / security notes**
- CLAUDE.md rule 5: recovering from an error must never skip or default past a DNC, consent, window or suppression check. A failed check means no
  call and no email.
- A process that exits mid-job leaves BullMQ jobs to be picked up again. The architect must say whether that can repeat a call or an email, and
  weigh it in the exit-or-continue decision.
- CLAUDE.md rules 4 and 6: no change to spend caps or signature checks. A 2xx for unprocessed webhook data would lose billing events.
- Messages from Prisma and vendor errors can hold the database host, query arguments and personal data; hence the safe-field rule. What Sentry
  already receives is unchanged.

**Open questions for a human:** none. Default chosen: the generic-body change above.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 main session: org-wide digest fix moved out of this item, because it would switch on emails and unmetered Gemini calls
