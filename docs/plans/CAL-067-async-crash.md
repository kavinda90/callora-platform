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
4. A rejecting handler in the crm app returns 500 through its real `createApp`, and the process keeps running. The test uses another real route or an
   injected handler, not `/api/ghl-embed/resolve`, which CAL-068 removes. *Manual, on the CAL-067 branch alone:* `GET
   /api/ghl-embed/resolve?locationId=%00` with no login, through `edge`, returns 500 and `core` does not restart, without any edit to
   `ghlPublic.ts`. Once both items are merged, 404 is the expected answer.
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

## Technical plan

### Approach
Patch the router layer of the Express copy that an app is using, once, in our own code. Every handler, old or new, then reaches Express's
normal error path when it rejects. `wireObservabilityFront`, which all nine `createApp` functions already call, applies the patch and mounts
the final error handler, so no service `app.ts` or route changes for this. The three bundles and the gateway call the same code directly.
The process handlers are attached when the app starts listening, so startup failures still exit. The process keeps running after an uncaught
exception.

I built a prototype against the installed versions (Express 4.22.1, Sentry 8.55.2, BullMQ 5.76.4, http-proxy-middleware 3.0.5, Node 22 and 20)
and ran it in the three built bundles with no Postgres. Today `core` exits 1 on the embed request and `io` on a Vapi webhook post without a body.
With the prototype both answer 500 and keep serving.

**Sign-off (CLAUDE.md §6): I approve these changes in `shared/src`:** `observability/crashGuard.ts` (new), `observability/{wire,sentry,metrics,index}.ts`
and `index.ts`. They affect every service and bundle image, so all are rebuilt. No new dependency, no migration, nothing for devops or
db-migration.

### Decisions
**1. How a rejection reaches an error handler: our own patch of `Layer.prototype`, taken from the app itself.**
- `app._router.stack[0].constructor` is the `Layer` class of that app's Express. Nothing is imported, so the right copy is always patched. Today
  there is one copy, hoisted to the root `node_modules`; no workspace or bundle has its own.
- It replaces `handle_request` and `handle_error`, which are looked up at call time. So import order and CommonJS or ESM output don't matter, and
  routers built before the patch are covered. Tested, also with OpenTelemetry's Express instrumentation active.
- It throws at startup if the class doesn't have those two methods (an Express 5 upgrade), so it can't silently stop working.
- Rejected: **`express-async-errors`**. It must load before any router is built, and in my test a router built earlier still hung. A handler that
  rejected with `undefined` **fell through to the next handler**, which for an auth middleware is a bypass. One that called `next()` and then
  rejected turned a good 200 into a 500. **Wrapping handlers**: about 300 edits, forgotten by the next route. **Express 5**: a major upgrade with
  other behaviour changes, and still no log, count or route pattern.

| Case | Result (tested) |
|---|---|
| Router, `app.use` middleware, mounted sub-app, four-argument handler | 500 |
| `router.param` handler | 500. `process_params` is wrapped too. The repo has none today |
| Rejects with `undefined`, a string, `"route"` or `"router"` | Becomes an `Error`: 500, never a fall-through |
| Calls `next()`, then rejects | Logged and counted. `next` is not called again; the next handler owns the answer |
| Answers, then rejects | Client keeps the whole answer. Logged and counted |
| Sends part of the answer, then rejects | Connection closed |
| Calls `next()` twice itself | Unchanged |

**2. Where the error handler goes: last in every app that is built, and last in each bundle.** It has four arguments, so it never sees a 404 and
never takes a request meant for a later app. Express also skips a mounted app while an error is pending, so an error raised by a bundle's own
middleware reaches the bundle's handler. Each error is answered, logged and counted once, by the app it happened in. Routers mounted straight
onto `io` and `edge` are covered by the bundle's handler. Bad JSON in `core` is answered by campaign-service's app for every route, as today.

Existing error handlers:

| Handler | Fate |
|---|---|
| `sentryErrorHandler` in shared (`sentry.ts:81`), in nine apps | Stays, directly before the new one. The bundles get it too, or Sentry would lose errors that reach it today as unhandled rejections |
| The gateway's copy (`services/api-gateway/src/index.ts:387`) | Same |
| Express's default (HTML page) | Never reached on an error. Still answers 404 |
| `upload.single` callback in `compliance.ts:119` | Unchanged: 413 and 400 with its own bodies |

**Status.** 4xx only if `err.expose === true` with a status of 400 to 499 (body-parser and raw-body errors), or a `URIError` with status 400
(Express's bad path parameter). Everything else is 500. Stripe, Google and Prisma errors have no `expose`. Multer errors have no status, so an
oversize upload to the two email imports stays 500, as today. Bodies: `{"error":"Internal server error"}` and `{"error":"Bad request"}`. Content headers the
handler already set are cleared, `Cache-Control: no-store` is set, and CORS and `x-request-id` headers stay. A 4xx is not logged or counted here;
`callora_http_requests_total` already has it.

**3. Nested callbacks.** I listed every async callback and unawaited promise with the TypeScript type checker. The real cases:

| Place | Problem | Fix |
|---|---|---|
| `lead-service/src/middleware/apiKeyAuth.ts:146`, `:151` | Two async callbacks whose promises are dropped. Every step inside is caught today, so it can only fail after a later edit | Send their rejection to `next` |
| `campaign-service/src/routes/campaigns.ts:571` | Not a crash: the `catch` of `POST /:id/followups` logs and never answers, and the success path has no answer either. The request hangs | `throw err` after the log; `res.json({ success: true, processed })` at the end, counting leads |

`compliance.ts:119-131`, the spec's example, is not a case: that callback is not async. It calls `next()`, so the async handler after it goes
through the patched layer (tested). An async callback given to a non-Express function **cannot** be covered by any patch, so guard test 1 rejects
new ones. I rejected answering such requests from the process handler: it can't tell a lost request from a failed fire-and-forget promise.

**4. Uncaught exceptions: keep running.**
- **Exiting can phone someone twice.** `campaignWorker` starts at the first lead again and does not skip leads already called. I ran a minimal loop of that
  shape on a real Redis and exited at lead 2: a new process picked the stalled job up and dialled leads 1, 2 and 3. A marketing batch of up to 100 emails
  and a cold send have the same gap (read, not run). A drain within 10 seconds doesn't help; a campaign takes minutes.
- Exiting would also bring back this item's problem: any exception a request can cause stops everyone, every time it is repeated.
- Cost: the process may hold a leaked resource or half-finished work. Docker does not restart an unhealthy container, so the count is the signal.
- **Startup still exits.** The handlers are attached on the server's `listening` event. Before that Node's default applies. Tested: a port in use
  and a throw while loading both exit 1, with and without Sentry.
- **Sentry.** With a DSN it adds its own two listeners. Its rejection listener **prints the whole error, message included**, and with it on the
  marker showed up in the output. Set it to `mode: "none"`: it still reports to Sentry (tested) and prints nothing. Its exception listener exits
  only if it is the only one, so ours stops that. It reports the first uncaught exception only; later ones are in the log and the count. Both
  `initSentry` functions need the change. Without a DSN nothing differs.
- **Entry points:** ten `services/*/src/index.ts`, three `bundles/*/src/index.ts` and `platform-service/src/worker.ts`. The nine service entries
  need no edit. `worker.ts` has no server, so it calls `installProcessHandlers` after it starts its worker.

**5. Work outside requests.** Tested with Redis down: BullMQ and ioredis print an error that has no listener and carry on, so nothing crashes.
Real gaps:
- `numbersWorker.ts` and `anomalyWorker.ts` have no `error` listener, so BullMQ prints the raw error.
- All 12 workers and the startup tasks log `err` or `err.message`, and count nothing (criterion 11). They switch to `watchWorker` and `reportError`.
- No timer or fire-and-forget promise lacks a `catch`. Redis connection logs stay as they are, including the host they print.

**6. Webhooks.**

| Handler | What a failure does today | After | Retry after a 5xx |
|---|---|---|---|
| Stripe | 500; a bad signature or missing key 400. All inside `try` | Same | Safe: writes set fixed values. No event id is stored, so a replay adds an audit row and sets the onboarding step back |
| Resend events, inbound | 500, `processedAt` unset | Same | Safe: keyed on `svix-id` |
| Vapi | 500 inside `try`. **With no body and any signature header: crash** | 500 | Safe: upsert by call id |
| GHL webhook | Connection lookup (`ghlPublic.ts:114`) and last write (`:173`): crash | 500 | Safe: nothing is written before the failure |
| GHL webhook in `core`, secret set, any signature header | Crash: the campaign app has parsed the body, so the HMAC gets an object | 500 (tested). Routing stays with CAL-028 | Fails again until CAL-028 |

No webhook handler records anything different because a crash became a 500. The one risky handler was `/api/ghl-workflow/trigger-call`, which queues a
call and then writes its record; CAL-068 removes it. A failed enqueue in the Vapi webhook still answers 200 (`webhook.ts:294`). Leave it: that
enqueue always fails today (see Follow-ups), so a 5xx would reject every end-of-call event.

**7. Proxies.** Upstream down, or closed before its headers: 504 from http-proxy-middleware, unchanged. **Upstream killed mid-answer: the client hangs**
(tested in both chunked and fixed-length form); the proxy process survives. Fix: on `proxyRes`, when the upstream response closes with `complete`
false, destroy `res`. One shared function, used in every `createProxyMiddleware` call in `edge` and the gateway.

**8. Log and metric.**
- One pino line, level error: `kind`, `app`, `requestId`, `method`, `route`, `status`, `errorName`, `errorCode`, `frames`. Never the error itself.
- Counter `callora_errors_total`, labels `service`, `kind`, `route`, `status`. The spec's three kinds don't fit jobs, so there are six: `request`,
  `rejection`, `exception`, `job`, `worker`, `startup`. For jobs `route` is `<queue>/<job name>`; for the rest it is `none`.
- `route` is the mount path plus the route pattern, noted when the error happens because Express has undone the mount path by the time the handler
  runs. The mount path is lower-cased: Express ignores case, so `/API/x` would otherwise create a new label. Before any route matched: `<mount>/*`
  or `unmatched`.
- `errorName` and `errorCode` must match `^[\w.$-]{1,64}$`. `requestId` comes from a client header, so it must match `^[\w-]{1,128}$`. `frames`
  are up to 10 `path:line:col`, read from the stack **after** the message is cut off; if it can't be found, no frames. The reporter never throws,
  whatever the error is.
- **Existing request metrics do leak:** `httpMetrics.ts:39` uses the raw path when no route matched, so a 401 or 404 puts record ids in a label,
  without a limit on the number of labels. In `core` a request is also counted once per app it passes. No line logs requests. Caddy
  sends only `/api/*` to `edge`, so `/metrics` is not public. Not fixed here; see Follow-ups.

**9. The gateway** cannot import `@callora/shared` (its Docker context is its own folder). It gets an identical copy of `crashGuard.ts`, as it already
does for its other helpers, and a test compares the two files byte for byte. It logs JSON with `console.error`. It has no `/metrics`, so it has no counter.

**Contract**
```ts
// shared/src/observability/crashGuard.ts — imports nothing but types, so the gateway can hold the same file
export type ErrorKind = "request" | "rejection" | "exception" | "job" | "worker" | "startup";
export interface ErrorReport { kind: ErrorKind; app: string; requestId?: string; method?: string; route?: string;
  status?: number; errorName: string; errorCode?: string; frames: string[] }
export function describeError(err: unknown): Pick<ErrorReport, "errorName" | "errorCode" | "frames">; // never throws
/** Patches the router layer (once per Express copy) and app.listen. The result mounts the final handler: call it after all routes. */
export function guardApp(app: Express, name: string, report: (r: ErrorReport) => void, before?: ErrorRequestHandler): () => void;
export function installProcessHandlers(name: string, report: (r: ErrorReport) => void): void; // once per process
export function closeWithUpstream(proxyRes: IncomingMessage, req: unknown, res: ServerResponse): void;

// shared/src/observability/wire.ts — the same, bound to the logger, the counter and sentryErrorHandler; exported from @callora/shared
export function guardApp(app: Express, name: string): () => void;       // wireObservabilityFront calls it
export function installProcessHandlers(name: string): void;
export function reportError(kind: ErrorKind, name: string, err: unknown, route?: string): void;
export function watchWorker(worker: WorkerLike, name: string): void;    // "failed" and "error" listeners
export { closeWithUpstream };
```
`installProcessHandlers` attaches listeners only; it removes none. The "patched" mark is a `Symbol.for` key on the prototype, so two copies of
this file never patch twice.

### Changes by owner
**One backend-dev does all of it, in one PR: 26 files.** This is an exception to one service per task: the parts only work together, and most service
edits are one or two lines. It includes `bundles/*/src/index.ts`, which no role in §6 owns. First run `npm ci`,
`npm run prisma:generate -w @callora/shared` and `npm run build -w @callora/shared`. Don't commit `shared/src/prisma/generated/**`.

**backend-dev** (only these files, in this order; no tests)
- [ ] `shared/src/observability/crashGuard.ts` (new), `metrics.ts` (counter), `sentry.ts` (`mode: "none"`), `wire.ts`, `index.ts`, and
  `shared/src/index.ts`. In `wire.ts` call `guardApp` after `requestIdMiddleware`. Rebuild `shared`.
- [ ] `bundles/{core,io,edge}/src/index.ts`: `guardApp` right after `express()`; call its result after the last route and before the CAL-019 check;
  `reportError("startup", …)` in the `bootWorkers` catches; `closeWithUpstream` in both `edge` proxies. Move no parser.
- [ ] `services/api-gateway/src/crashGuard.ts` (copy), `observability.ts` (`mode: "none"`), `index.ts` (as for `edge`; all six proxies).
- [ ] Workers: `watchWorker` in place of the `failed` and `error` listeners, `reportError` in the schedule catches. `campaign-service`, `billing-service`,
  `crm-service` and `notification-service`: `src/workers/index.ts`. `calling-service/src/workers/numbersWorker.ts`,
  `platform-service/src/risk/anomalyWorker.ts`. Keep the `completed` listeners. `platform-service/src/worker.ts`: `installProcessHandlers`.
- [ ] Startup catches: `campaign-service/src/app.ts` (`ensureCallWindowDefaults`) and `src/index.ts` of billing, calling, crm and notification.
- [ ] `lead-service/src/middleware/apiKeyAuth.ts` and `campaign-service/src/routes/campaigns.ts`: the two fixes in decision 3.
- [ ] `npm run build --workspaces --if-present`.

Leave alone: `ghlPublic.ts` and the GHL proxy lines (CAL-068), `coaching.ts`, all other routes, `httpMetrics.ts`.

**qa** (`**/__tests__/**`, `tests/**`, vitest configs)
- [ ] `tests/_stubs/callora-shared.ts`: re-export the real functions above, `wireObservabilityFront` and `registry`. Service tests that mock
  `@callora/shared` by hand need `reportError` and `watchWorker` where they load a changed file.
- [ ] `vitest.root.config.ts`: map `@callora/<service>/dist/*.js` to that service's `src`.
- [ ] The tests below.

**security-reviewer**: `docs/reviews/CAL-067-security.md`. Focus on the status rule, the log fields, and auth middleware that rejects. Runs criteria 9,
10 and the original request of criterion 4 on the built bundles.

### Schema
None. No migration.

### Cross-cutting checks
- **Tenant scoping (rule 1):** no query changes. A rejecting auth middleware ends the request and never falls through.
- **Secrets (rule 2):** a vendor or Prisma message no longer reaches our error log through these paths. No key is read.
- **Quota and spend cap (rule 4):** order unchanged. The gateway already lets a request through when billing-service is unreachable or answers 5xx, so a
  500 in place of a crash changes nothing there.
- **DNC/consent (rule 5):** a check that throws ends the job or the request. Nothing here catches an error and carries on. Decision 4 avoids repeat calls.
- **Webhook signatures (rule 6):** not touched; raw-body routes stay first.
- **Audit log:** not applicable.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. **[18] `tests/crash-guard.test.ts` (new, root), source scan.** Entry points are the files under `services/*/src` and `bundles/*/src` that import
   `dotenv/config`; every folder in `services/` and `bundles/` must have at least one. Fail if:
   - an entry point neither listens on a guarded app nor calls `installProcessHandlers`, or listens other than through `app.listen(`;
   - an app calls `wireObservabilityFront` or `guardApp` without calling the result after its last route;
   - a file has more `new Worker(` than `watchWorker(`, or a `createProxyMiddleware(` without `closeWithUpstream`;
   - an async function is passed to a call outside this list: router methods, `map`, `then`, `$transaction`, `$use`, `Worker`, `timeVendorCall`,
     `withSpan`, `startActiveSpan`, and the two in `apiKeyAuth.ts`. Use the TypeScript parser, not a regex;
   - a mount path contains `:`, the lockfile has a second `express`, or the gateway's `crashGuard.ts` differs from the shared one.

   Prove each rule on an in-memory sample.
2. **[1, 2, 3, 18] Same file, behaviour.** Replace `express.application.listen` with a stub that keeps the app, import each entry point found above, insert a new router
   before the final handler, and serve it. Cases: the table in decision 1, a synchronous throw, a router in a mounted sub-app, and a marker error.
   - 500, the exact body, and the next request succeeds. The marker, stack and class name are in neither the response nor the log.
   - One log line with only the allowed fields; the counter goes up by one, with `route` as the pattern for a request with an id in its path.
   - Emitting `listening` adds one listener for each process event. Without the guard call the test fails.
3. **[3, 15] `tests/crash-guard-unit.test.ts`.** Bad JSON 400, oversize 413, `%ZZ` in a path 400, refused CORS origin 500; an error with `statusCode` 401 gives 500; a
   handler's own 409 is unchanged; 404 passes through two mounted apps to the third. `describeError` with: `null`, a throwing getter, a message
   that contains a fake stack line, and an odd `name` and `code`.
4. **[12] Child process** (`tsx`, `NODE_ENV=production`), with and without `SENTRY_DSN` set to a local sink: a rejection and an exception are each logged without the
   marker, and the process still answers. A port in use exits non-zero.
5. **[4] crm-service:** an injected rejecting router in the real `createApp()` (the contacts routes catch their own errors). **Do not use
   `/api/ghl-embed/resolve`**; CAL-068 removes it.
6. **[5] campaign-service:** `POST /api/coaching/generate` with `{}` and `{"userId": null}` gives 500, with no email and no Gemini call; a per-user digest still works.
   `POST /:id/followups` answers on success and on failure.
7. **[8] billing-service:** `POST /checkout` with no Stripe key: 500, then another route works.
8. **[11]** For `watchWorker`: a failing job raises the count and logs no marker, and the job function still rejects, so BullMQ marks it failed. One case for a worker `error`, one for a
   startup task.
9. **[13, 14] Webhooks:** Vapi with no body and a signature header 500; GHL with a pre-parsed body 500; GHL lookup failure 500 and no sync event. Bad and missing signatures as today. Existing webhook
   tests unchanged.
10. **[16, 17] Proxies**, in `edge` and the gateway: upstream refused 504; killed mid-answer, the client connection ends within a second.
11. **Cross-tenant negative:** no new query, so none is needed. Instead, one service's `requireAuth` made to reject: 500, and the handler does not run.
12. **[9, 10]** Manual, by the security reviewer. **[19]** Full build and `npm run test:all`.

### Risks & rollback
- **One function carries every request.** A mistake breaks all routes. Tests 2 and 3 run it through every app.
- **It relies on Express 4 internals.** An upgrade fails at startup, not silently. Remove the patch when moving to Express 5.
- **A process that stays up in a bad state** is seen only in `callora_errors_total`. Alerts are out of scope. Until they exist, check it after a deploy.
- **More errors become visible.** Handlers that crashed and restarted unnoticed now log and count.
- **Merging with CAL-068.** It deletes GHL proxy lines in `bundles/edge/src/index.ts` and `services/api-gateway/src/index.ts`. The edits here are in the
  imports, right after `express()`, the proxy options and the end of the file, so a conflict is unlikely and small. Either can merge first; the second rebases, keeps both
  sides and runs guard test 1.
- **Rollback:** revert the PR and redeploy the three bundles. No data changes.

### Order
1. backend-dev: `shared`, then bundles and gateway, then services. qa can write tests 1, 3 and 4 against the contract at the same time.
2. qa: stub, config, the other tests.
3. security-reviewer, with the manual runs.

### Follow-ups to file (not in this item)
- **Every deploy can repeat calls and emails:** `core` and `io` exit on SIGTERM without closing their workers, and the campaign and batch workers start again from the first
  recipient. Skip leads already called and close the workers on shutdown. High, before go-live.
- **BullMQ rejects more job ids than CAL-037 lists:** `callCompleted:<id>` (`calling-service/src/routes/webhook.ts:292`), so no follow-up runs after a call; `provision:<org>`
  (`routes/internal.ts:33`); `delivery:<id>` (`crm-service/src/routes/webhooks.ts:352`, `:386`). I tested the id shapes, not the routes.
- **Request metrics** (decision 8): raw paths in labels, and requests counted several times in `core`.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 main session: org-wide digest fix moved out of this item, because it would switch on emails and unmetered Gemini calls
- 2026-12-25 architect: technical plan added
- 2026-12-25 backend-dev: crash guard in shared and gateway, bundles and proxies wired, workers and startup catches report safe fields, followups and requireApiOrJwt fixed; build and test:all pass, bundles smoke-tested without a database (4e822b1, 5254f0c, 3412a85)
- 2026-12-25 qa: plan tests 1 to 11 added (guard, behaviour, processes, proxies, workers, webhooks); mutation checks pass; one latent gap pinned with it.fails in lead-service requireApiOrJwt (cb131f6)
- 2026-12-25 main session: pinned gap fixed (a49bbab), main with CAL-068 merged in
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-067-security.md); criteria 9 and 10 met on the real bundles; CAL-086 raised to High
