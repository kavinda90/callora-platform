# CAL-086 — Request metrics can't be used to exhaust memory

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

**Behaviour changes.** A refused origin gets 403 with `{"error":"Bad request"}`, not 500. Totals for `core` drop, because requests are no longer counted
several times. The Grafana panel by `route` keeps working with fewer values.

**Out of scope.** The `service` label, which is `callora` where `SERVICE_NAME` is unset; the rate limits themselves (CAL-072).

## Technical plan

`shared/src/observability/httpMetrics.ts`: the new label, and a mark on the request so that only the first middleware counts it. In `edge` and the
gateway the CORS callback passes an error with `status: 403` and `expose: true`, which the crash guard answers without logging. `sentryErrorHandler` (both copies) skips errors with
`expose: true`. `shared/` sign-off:
`httpMetrics.ts` and `sentry.ts`, no change to exports. No schema or dependency change. Rollback: revert.
qa covers criteria 1 to 4; the security reviewer runs criterion 5.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 main session: implemented (9700976); full build and existing tests pass
