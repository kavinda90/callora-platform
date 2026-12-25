# CAL-061 — security review

Branch `cal-061-token-revocation` vs `origin/main` (f58c89a..5fdec65; production change 2adcf94). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-061-token-revocation.md`. Origin: `docs/reviews/CAL-055-security.md` finding 2.

**Verdict:** PASS WITH NOTES

I found no way for a stale or forged token to get in, and no way for a user with a current token to be locked out. CAL-055 finding 2 is fixed in
all eight services. The only finding in the branch itself is Low (finding 9). Running the real bundles exposed older problems that this branch
did not cause. Findings 1 to 5 should be fixed before go-live; none blocks this merge.

## Verified independently
- **Real stack.** Clean build of 5fdec65 in a scratch copy. The real `core`, `io` and `edge` bundles, and analytics-service alone, ran on a scratch
  Postgres 17 and Redis with all migrations applied. Only the pgvector type and index were stubbed. No vendor keys were set. Everything was
  stopped and deleted afterwards.
- **Scratch-only edits:** the edge rate limits were raised after I measured them (finding 5), and one line was removed to test GDPR
  revocation (finding 2).
- **Tests.** `npm run test:all`: 11/11 workspaces pass, in three runs. An earlier run, made while I was load-testing the same machine, reported five
  workspaces failing. I did not capture the cause. The three I reran alone passed.
- **Scope.** No schema, migration, lockfile or CLAUDE.md §7 file changed.

## Tokens that must be refused
- 42 bad tokens against 11 routes covering all eight services, `/api/v1` and `/api/me`: all 401. They cover `alg: none`, an RS256 header with an HMAC
  signature, no algorithm, wrong, empty and platform secrets, expired and not-yet-valid tokens, the unsubscribe shape, non-object payloads, and
  wrong types or values for `userId`, `organizationId`, `role` and `tokenVersion` (including `true`, `[]`, `-1`, `0.5` and `1e999`).
- **Header quirks.** Lower-case scheme, double space, tab, `Basic`, bare `Bearer`, and a bad token followed by a good one: 401. With duplicate headers the
  first wins. `x-user-id`, `x-organization-id` and `x-user-role` alone, a cookie, or `?token=` give nothing; no service reads those headers for identity.
  A valid token followed by extra text is accepted, as before.
- **Other things signed with `NEXTAUTH_SECRET`.** Unsubscribe links are JWTs with no `userId`. OAuth state, tracking and reply tokens are not JWTs.
  Impersonation tokens are meant to work. The algorithm is not pinned, but with a string secret `jsonwebtoken` 9.0.3 accepts only HS256, HS384 and
  HS512, all of which need the secret.

## Users who must not be locked out
- Login through edge worked on 10 routes across all eight services, for an admin and a member.
- **Role change (criterion 6, at API level):** the demoted user's old token got 401 on all 10 routes on the next request. Signing in again worked with the
  new role, other users were unaffected, and setting the same role again revoked nothing.
- **Password reset:** immediate 401 on all 10, then login worked. Asking for a reset link revokes nothing.
- **Impersonation:** a token from the real endpoint worked on all 10, was refused on platform routes, and died on a version bump. A new one worked.
- `req.user` is still the whole decoded token, with `email` defaulting to `""`. Handlers read only `userId`, `organizationId`, `email` and `role`.

## Status codes and failure
- Two primary-key SELECTs per check in every service. None for a bad signature or bad claim types.
- **Postgres stopped:** 503 on all 10 routes, with a generic body, and 401 for a bad token. All 10 returned to 200 when it came back, with no restart.
- **Pool exhausted:** 503 after the pool timeout (`P2024`). A lookup blocked by a table lock waited until the lock cleared, because no query has a time
  limit. The old code behaved the same way.
- 401 comes before 402. `PAST_DUE`, `SUSPENDED` and `CANCELED` gave 200 on three `/api/me` routes and 401 once revoked. The 402 rules are unchanged.
- `next()` runs only after `ok: true`, outside any `try`. The check itself cannot reject. The 500 for a missing secret is covered by the unit tests only.
- About 13,800 failures logged only a name and a code. No token or signing secret appeared in any log.

## Coverage
- **Every mounted route.** I listed all 312 from the running apps and called each with a revoked token. 215 answered `Token revoked`. I went through the rest:
  health, login and registration, signed webhooks, OAuth callbacks, unsubscribe and tracking, Zapier, `/internal`, the cold-email admin token and
  platform routes. None accepts a tenant login. Two GHL routes have no effective auth at all (finding 3).
- **Allow-lists** in `tests/tenant-auth-guard.test.ts`: every entry is justified.
- **`/api/v1`:** a key and a JWT are each metered once, and a refused JWT is not metered. The key path makes no user lookup. A stale JWT sent with a valid
  `X-API-Key` is refused.
- **Writes to the user row.** Reset, role change and GDPR delete bump the version. No other code changes `role`, and none changes `organizationId`.
  The GDPR bump never commits today (finding 2).

## Findings
All except finding 9 pre-date this branch.

**1. High: anyone on the internet can crash the core bundle with one request.** `services/crm-service/src/routes/ghlPublic.ts:200-218` has no `try`, and
no process handles unhandled rejections, so Node 22 exits. `GET /api/ghl-embed/resolve?locationId=%00` through edge, with no login, killed `core`:
campaigns, leads, CRM, analytics and their workers. Docker restarts it, and repeating the request keeps it down. The cause is general: any async
handler without a `catch` does this. Stopping Postgres under load killed `io` and `edge` the same way (`billing.ts`, `auth.ts`), and so did
`POST /api/billing/checkout` when Stripe was not configured (`billing.ts:87`). Fix: forward async errors to an Express error handler in every app,
add a last-resort process handler, and validate `locationId`.

**2. High (legal): GDPR deletion never succeeds, and it cancels the subscription first.** `services/crm-service/src/routes/privacy.ts:353` calls
`tx.apiKey`, a model that no longer exists. The request returned 500 and the transaction rolled back: no data erased, no login revoked. The
Stripe cancellation at `:251` runs before it. With that line removed in scratch, deletion worked and all the org's tokens got 401. Fix: delete
or revoke `publicApiKey` rows instead, and test against the real client.

**3. High: two GHL routes work without authentication.** (a) `ghlPublic.ts:204` checks the embed token only if one is sent. With only a location
id I got an org's name; the same response carries recent call names and booking notes. (b) `:285` checks the signature on `/trigger-call` only if
the header is sent. Anyone who knows a location id and contact id could queue a real, billable call (read, not run). Fix: require both, and fail
closed when the secret is missing. CAL-028 covers webhook signatures; add these two routes to it or file them separately.

**4. High (business): an overdue tenant cannot pay in the app.** On the running service a `PAST_DUE` admin got 402 from checkout, portal, credits,
setup-intent and top-up (`services/billing-service/src/middleware/requireAuth.ts:32`). `/api/settings` is also 402, so the dashboard sends them to
the onboarding wizard. Only a payment made on Stripe's side could recover them. After 14 days the org becomes `CANCELED`. Fix: let billing routes
accept `PAST_DUE`, and decide about `SUSPENDED` and `CANCELED`.

**5. Medium, High once there are several customers: the edge allows 60 requests a minute per IP for everything.** `bundles/edge/src/index.ts:215`
mounts `platformLimiter` with no path, so tenant traffic passes through it. Request 61 to `/api/contacts` got 429, although `apiLimiter` allows
120. Frontend server calls come from one container, so all customers should share that allowance (read, not run). Fix: mount it on `/api/platform`, and
key tenant limits by user or org.

**6. Medium (required before go-live, CAL-023): a revoked user lands in the onboarding wizard.** `frontend/src/app/actions/onboarding.ts:44` swallows the
401. Not a security hole, since every call still returns 401. But each reset or role change now leaves a user on a misleading page until they sign
out by hand, and a 503 does the same. CAL-023 should sign out on 401, not on 503, and stop that redirect.

**7. Medium: API keys outlive an admin's demotion.** A key kept working after its creator was demoted. Keys never expire and read all contacts, leads
and deals. Another admin can see and revoke it, but nothing prompts them to. The Zapier token has the same gap (read, not run). Fix: on demotion,
revoke that user's keys or make the admin choose. Do it before customers use API keys.

**8. Low (CAL-022): `services/lead-service/src/middleware/apiKeyAuth.ts:132` returns `err.message`.** With Postgres stopped, a made-up key got Prisma's
text with the database host and port. No tenant data or secret. `POST /api/auth/login` with an empty body also returns Prisma text. Add both
to CAL-022.

**9. Low (this branch): the guard test has blind spots.** `tests/tenant-auth-guard.test.ts:75,101` does not scan `shared/src`, knows only two JWT
libraries, and cannot see a route with no middleware, as its header says. Scenario: a new router is mounted without `authenticate` and every test
passes. Fix: add a test that walks each app's routes with a revoked token against a reviewed list of public routes, as I did here.

## Not verified
- The frontend: criterion 6 in a browser, and what a revoked or overdue user sees (read only).
- The standalone api-gateway, and the other services outside their bundles. The bundles run the same service code.
- Any Stripe, Vapi, GHL, Google or email call, and Docker or Caddy networking.
- Whether trials ever expire. `trialExpiryWorker.ts:94` skips `TRIALING`, the status registration sets (`auth.ts:122`). Read only; worth a check.

## Before go-live
CAL-023 and findings 1 to 5. Deploy all three bundles together, because a bundle still on the old build keeps accepting revoked tokens.

## Summary for the human
CAL-061 is safe to merge. When a password is reset or a role changes, the old login now stops working everywhere on the very next request, and
normal logins, admin impersonation and API keys keep working. I confirmed this on the real services with a real database, including forged tokens
and a database outage. The testing also turned up serious older problems that need backlog items before launch: a single anonymous web request can
crash a large part of the backend, GDPR deletion always fails after cancelling the subscription, two GoHighLevel endpoints need no login, overdue
customers cannot pay in the app, and a rate limit is far too low. Do CAL-023 next, so that signed-out users see the login page.
