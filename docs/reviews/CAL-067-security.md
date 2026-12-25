# CAL-067 — security review

Branch `cal-067-async-crash` vs `origin/main` with CAL-068 merged in (code 4e822b1, 5254f0c, 3412a85, a49bbab; tests cb131f6; reviewed at 47349a9). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-067-async-crash.md`. Origin: `docs/reviews/CAL-061-security.md` findings 1 and 3, `docs/reviews/CAL-062-security.md` finding 5.

**Verdict:** PASS WITH NOTES

The guard does what the plan says. I found no way past a login check, no double or lost answer, and no measurable slowdown on the real bundles. Findings 4 and 5
are small and come from this branch. Findings 1 to 3 pre-date it. **Finding 1 is High, needs no login and must be fixed before go-live.**

## Verified independently
- **Real processes.** Clean builds of this branch and of `origin/main` in a scratch copy, run side by side as `edge`, `core` and `io` (Node 22, production mode) on scratch Postgres 17
  (pgvector parts stubbed) and Redis, with outside connections blocked. Everything was stopped by PID and deleted.
- **Tests.** `npm run test:all`: 11/11 workspaces pass, 1795 tests. No new `.skip`, `.only`, `.fails` or `.todo`. The build passes.
- **Scope.** No migration, dependency, `.env*` or CLAUDE.md §7 file changed. The gateway's `crashGuard.ts` is byte-identical to the shared one.

## The original crash requests

| Request | `origin/main` | This branch |
|---|---|---|
| `POST /api/coaching/generate` with `{}` and `{"userId":null}` | `core` exits | 500, stays up |
| `POST /api/billing/checkout`, no Stripe key | `io` exits | 500, stays up |
| `/api/ghl-oauth/callback` with `state` twice, no login | `core` exits | 500, stays up |
| `/api/calendar-oauth/callback` with `state` twice, no login | `io` exits | 500, stays up |
| Vapi webhook with no body and any signature header | `io` exits | 500, stays up |
| `/api/ghl-embed/resolve?locationId=%00` | 404 (CAL-068) | 404 |

Each 500 has the fixed body and raised `callora_errors_total` on `/metrics` by one. Unknown paths, OPTIONS, HEAD, 401 and bad-signature answers have the same status as before. The only change is
the planned one: bad JSON, a bad `%` in a path and a refused origin now get the generic JSON instead of an HTML page.

## Criteria 9 and 10
40 requests per second through `edge`, over 17 or 18 routes in all three bundles, for 92 seconds, with the same load on the old code.

| | This branch | `origin/main` |
|---|---|---|
| **Postgres stopped 60 s** | 3556 sent, 3556 answered. Slowest 24 ms. No restart (start times unchanged). No 5xx once recovered | `edge` died at once; 3205 requests refused |
| **Redis stopped 60 s** | 3549 sent, 3549 answered. No restart. Cancelling a campaign waits for Redis, at most 60.8 s. A job due during the outage ran afterwards | Same, at most 60.8 s |

**Speed.** `/health` 14.9k to 17.1k requests per second against 14.6k to 17.3k before; a logged-in database route 3.9k to 4.1k against 4.1k. A bare Express app with 20 async middlewares lost between
2% and 20% per run, which real routes hide.

## `crashGuard.ts`, line by line
- **Login bypass: none.** I made a middleware, a route handler (async and sync) and a `param` handler fail with `undefined`, `null`, `0`, `""`, `false`, `"route"`, `"router"`, `{}`, `NaN`, a BigInt
  and a Symbol, over real sockets. The middleware also called `next()` 5 ms later. All 44 answered 500 and the protected handler never ran.
- **Mixed apps.** A router built before the patch, an app that never called `guardApp`, a mounted sub-app and a rejecting error handler all give one 500.
- **Connections.** A pipelined or keep-alive request after a 500, HEAD, 413 or closed answer is served normally. A client that leaves early causes one log line at most and no crash. A cut-off
  upload is not logged.
- **Lazy promises.** The guard calls `.then` on what a handler returns, which starts a Prisma query. A type-aware scan of every service and bundle found no synchronous handler that returns one.
- **Async generators** as handlers never ran under Express 4 and still don't: the request hangs, as before. The repo has none.
- **Status rule.** Only errors with `expose === true`, or Express's own path error, keep a 4xx. An error with `statusCode` 401 gives 500.

## Logs, metrics, Sentry
- After all runs, no log held an address, database host, query string, message or test marker from the guard. The attacker controls only `requestId` (letters, digits, `_`, `-`, up to 128) and the method.
- 30,000 failing requests with changing paths, letter case, ids and origins made **2** series of `callora_errors_total`. A 5 MB message and a hostile stack take 3 ms or less to describe.
- A refused origin costs the attacker one request and us one 1.4 KB log line, before any rate limit. The old code wrote 2.4 KB and the origin itself, so this is better, not new.
- **Known limit.** If code changes `err.message` after the error is created, a line in the old message shaped like a stack frame can reach `frames` (`crashGuard.ts:98-102`). I reproduced it with a made-up
  error. I know of no code that does this, so it is not a finding.
- **Sentry**, with a local sink: errors arrive once, nothing is printed, no `Authorization` header is sent. It still receives full messages, as before.

## Staying up after an uncaught exception
- **Safe here.** I raised an uncaught exception and a rejection in all three live bundles, with Sentry on. Both were logged without the message, and all kept serving.
- **State.** The repo has no Redis lock and no in-process spend counter. Campaign slots are released in a `finally` and expire after 10 minutes. Database transactions roll back when they reject.
- **Remaining cost.** An exception thrown in an event callback inside a job would leave that job waiting and its worker slot used until a restart. I found no code that does this: the only stream
  callbacks are three CSV imports, and hostile files did not break the parser. Watch `callora_errors_total{kind="exception"}`.
- **Compliance.** With the table for the tenant or the platform do-not-call list missing, `/internal/call` answered 500 and 451 and made **no** outbound attempt. With both present it tried to dial Vapi once.
  The branch changes no check. In one existing email path a failed suppression check still sends (`services/notification-service/src/lib/email.ts:115-117`, CAL-054, already a go-live gate).
- **Startup and shutdown.** A missing secret and a port in use still exit 1 in all three bundles. SIGTERM exits in about 65 ms, before and after.

## Webhooks and proxies
- No signature check, parser or raw-body route changed. A bad Vapi signature is still 401, a bad Stripe one 400. The Stripe, Resend and GHL failure cases are covered by qa's tests, which I read and ran.
- Retries are safe for the reasons in plan decision 6. An upstream killed mid-answer is covered by qa's tests in `edge` and the gateway.

## The guard test's blind spots
The source scan can't see an async function that is imported and passed by name, or a dropped promise that isn't a callback. I checked both with the type checker. **They don't matter today:** the dropped promises are
the two `bootWorkers()`, two `initSentry()`, the Stripe setup and the enrichment job in `lead-service/src/routes/internal.ts:178`, and each catches its own errors.

## Findings

### 1. High, pre-existing, before go-live: anyone can use up the memory of `edge`
- **Where.** `shared/src/observability/httpMetrics.ts:39-41`. When no route matched, the raw path becomes a metric label. It is kept for the life of the process, also for requests answered 401, 404 or 429.
- **Confirmed.** From **one** address, with no login, requests to `/api/leads/<number>`: 60 answers of 401, then 429. `edge` grew from 102 MB to 457 MB after 100,000 requests and 1,258 MB after 430,000.
  `/metrics` then answered 500, so the new error counter can't be read either.
- **Scenario.** `edge` has 512 MB in `docker-compose.compact.yml`. One machine at 500 requests per second fills that in about four minutes and all tenants lose the service. The rate limit doesn't help.
- **Why now.** This branch didn't touch the file, but it is now the easiest way to take `edge` down. The plan lists it as a follow-up without a priority.
- **Fix.** Use the route pattern, or `<mount>/*` or `unmatched` as the guard does. Test that many different paths make one series.

### 2. Medium, pre-existing (read, not run): a failed follow-up run can phone the same person twice
- **Where.** `services/campaign-service/src/routes/campaigns.ts:499-571`. A lead's status changes only after its call has ended.
- **Scenario.** The call is placed, then the poll or the update fails, for example because `io` restarts. The lead stays `PENDING_RETRY`, so the next click dials again. The request used to hang; it now answers
  500, which is right but invites that click.
- **Fix.** Mark the lead as called before polling. Put this in the plan's "skip leads already called" follow-up, which is also before go-live.

### 3. Low, pre-existing: anyone can push useful lines out of the logs
- **Where.** `bundles/edge/src/index.ts:120-129`. A refused origin is an error, and it runs before the rate limits. Docker keeps a few 10 MB log files, so some tens of thousands of requests replace them all.
  With Sentry on, each one also uses up quota.
- **Fix.** Refuse with `cb(null, false)`, or answer 403 without an error.

### 4. Low, this branch: a failed job's log line has no job id
- **Where.** `shared/src/observability/wire.ts:77-81`. The line has queue, job name, error name, code and stack positions. The id and the message are gone.
- **Is it enough?** Mostly. BullMQ kept the id, `failedReason` and stack of a job I made fail. But the admin's failed-job page reads only the queues in `services/platform-service/src/routes/dlq.ts:16-23`. The email,
  cold-email, billing and tenant-webhook queues are not in it, so for those someone must search Redis by time.
- **Fix.** Log `job.id` when it matches `^[\w:.-]{1,128}$`, and add the missing queues to the page.

### 5. Low, this branch: nothing tells anyone that errors are rising
- **Where.** `shared/src/observability/crashGuard.ts:379-381`. A crash used to be visible as a restart. Now a damaged process looks healthy, and the count is the only sign. The plan puts alerts out of scope.
- **Fix.** Before go-live, alert on `kind="exception"` above zero and on a sharp rise in `kind="request"`.

## Before go-live
1. Finding 1.
2. Finding 2, with the plan's follow-up on repeated calls and emails at every deploy.
3. An alert on `callora_errors_total` (finding 5).
4. Already on the list and still true: CAL-054 (email sent when the suppression check fails) and CAL-073 (Stripe key failure kept until restart).

Rebuild and deploy all three bundles together.

## Not verified
- Docker, Caddy, the live server, Node 20 service images as separate processes, and real Stripe, Vapi, Resend and HighLevel traffic.
- A campaign or email batch interrupted by a real outage. I tested the call checks one by one, not a full campaign.
- The limit in finding 1 inside a 512 MB container. I measured growth without a limit.
- OpenTelemetry switched on together with the guard. The architect tested it; I did not.

## Summary for the human
CAL-067 is safe to merge. The requests that could take down the backend for everyone now fail only for the person who sent them, and the system survived a minute without its database and a minute without Redis, then recovered
by itself. No failing login check lets anyone in, and no failing do-not-call check led to a call. Before launch, fix one older problem I measured on the way: a stranger can fill the front server's memory by requesting many
different addresses. Also stop repeated calls after an interrupted follow-up run, and set up an alert on the new error counter, because a sick process no longer restarts and shows itself that way.
