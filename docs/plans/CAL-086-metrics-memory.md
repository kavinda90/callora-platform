# CAL-086 and CAL-072 — Edge hardening: metric memory and rate limits

needs-approval: no (backlog order, D-010) · type: security · owner: backend-dev · services: `shared/`, `bundles/edge`, api-gateway

## Spec

**Problem.** `docs/reviews/CAL-067-security.md`, findings 1 and 3.
- When no route matched, the request metrics used the raw path as a label. Each new label value stays in memory, so 430,000 requests with
  different paths from one IP, with no login, took `edge` past 1.2 GB. Its limit is 512 MB. The label also held record ids.
- `core` counted a request once per app it passed.
- A refused CORS origin was logged as an error before any rate limit, so it could push out the logs.

**Acceptance criteria**
1. The `route` label is the lower-cased mount path plus the route pattern, `<mount>/*` when a mount matched but no route, or `unmatched`. Never a raw path.
2. In every bundle and service, 1,000 requests with different paths, letter case and ids, answered 200, 401, 404 or 429, add only a handful of label sets.
3. One request adds one to `callora_http_requests_total`, however many apps it passes.
4. A refused origin gets 403, no CORS headers and no error line, does not raise `callora_errors_total` or send a Sentry event, and doesn't reach a route. Allowed origins and
   requests with no origin work as before.
5. Real `edge`: memory stays flat over 100,000 different paths.
6. Full build and `npm run test:all` pass.

**CAL-072: rate limits** (`docs/reviews/CAL-061-security.md`, finding 5). One PR with CAL-086, because both change the same lines of `edge` and need the same run.
- `edge` mounted the platform limiter (60 a minute) and the login limiter with no path, so both counted every request.
- `apiLimiter` counts by IP. The frontend server calls from one address, so all customers would share 120 requests a minute.
- The login limiter skips private addresses, but took all of `172.*` as private. Most of that range is public, so attackers there had no login limit.

7. In `edge`, tenant requests count only against `apiLimiter`; `/api/auth` against the login limiter; `/api/platform` against the platform limiter, and
   its sign-in (`/api/platform/auth`) against the login limiter too, as before. `/api/me`, `/api/developer` and
   `/api/audit-log`, which the auth app answers, also count once against `apiLimiter`. No public API route in `edge` is left without a limiter,
   except vendor webhooks and `/api/status`, as today.
8. `apiLimiter` in `edge` and the gateway counts each signed-in user separately, whatever their address: one user reaching the limit does not affect another.
   A missing, forged or expired token counts by IP, and a forged one can't use up a real user's allowance or get a new allowance.
9. The login limiter skips only 10/8, 172.16/12, 192.168/16 and loopback.
10. Limits, 429 bodies and headers are otherwise unchanged. A request over the limit causes no database read or vendor call.

**Behaviour changes.** A refused origin gets 403 with `{"error":"Bad request"}`, not 500. Totals for `core` drop, because requests are no longer counted
several times. The Grafana panel by `route` keeps working with fewer values.

**Out of scope.** The `service` label, which is `callora` where `SERVICE_NAME` is unset; the login limit for sign-ins that arrive through the frontend server, which is skipped as before; one shared limiter store
for several `edge` processes.

## Technical plan

`shared/src/observability/httpMetrics.ts`: the new label, and a mark on the request so that only the first middleware counts it. In `edge` and the
gateway the CORS callback passes an error with `status: 403` and `expose: true`, which the crash guard answers without logging. `sentryErrorHandler` (both copies) skips errors with
`expose: true`. `shared/` sign-off:
`httpMetrics.ts` and `sentry.ts`, no change to exports. No schema or dependency change. Rollback: revert.
CAL-072: `rateLimitUser` in the gateway's `tenantAuth.ts` verifies the token and returns a key, used by `apiLimiter` in both. It costs one extra signature
check per request. Each limiter in `edge` is mounted on its path, and the private-address test uses the right 172 range.
qa covers criteria 1 to 4 and 7 to 10; the security reviewer runs criterion 5.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 main session: implemented (9700976); full build and existing tests pass
- 2026-12-25 main session: CAL-072 added to this branch (05891d9); full build and existing tests pass
- 2026-12-25 qa: 159 tests for criteria 1-4 and 7-10, 18 of 18 mutations fail them; one bug pinned with it.fails: a 500 from a mounted router loses the mount path in the route label (e5c9c13)
- 2026-12-25 main session: fixed the label bug qa pinned (c3a71ff); full build and all tests pass; CAL-088 to CAL-090 filed
