# CAL-114 — Sentry gets no private data

needs-approval: no · type: security · owner: main session · migration: none · dependencies: none

## Problem
With `SENTRY_DSN` set, the Sentry library adds each failed or sampled request by itself: the login token, cookies, the body (passwords included), the
query string, and breadcrumbs that repeat log lines and outgoing URLs. Run in the CAL-092 review (finding 5). No compose file sets the DSN today.

## Acceptance criteria
1. No header, cookie, body, query string, IP address, breadcrumb, user or extra data reaches Sentry, from errors or sampled requests.
2. Unknown new fields are dropped, not sent.
3. The error, its stack, the request id, method and path still arrive.
4. This holds in the services and bundles, the gateway, and the frontend's browser, server and edge setups.

## Design
One small filter with a list of allowed fields, used in `beforeSend` and `beforeSendTransaction` (and `beforeSendSpan` in the frontend).
It lives in `shared/src/observability/sentryScrub.ts`. The gateway and the frontend can't import shared, so they hold copies and a test compares them,
as for `crashGuard.ts`. The change in `shared/` only adds this file and uses it in `sentry.ts`.
The browser's session replay settings are removed: replay was never loaded, and it would record what customers type.

## Not covered
- **Error messages are sent as they are.** They can still quote data, for example from Prisma. CAL-092 removed Google's and Stripe's text.
- OpenTelemetry traces are a separate path (CAL-117).

## Log
- 2026-12-25 main session: built, with tests against the real library and a local stand-in for Sentry
