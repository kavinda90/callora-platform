# CAL-019 — no hard-coded fallback secrets

needs-approval: no · type: security · owners: backend-dev (9 services), devops (dev compose), qa · services: all except api-gateway

## Spec

**Problem.** Secrets defaulted to public strings when their env var was missing:
`NEXTAUTH_SECRET || "fallback_secret"` in 8 `requireAuth` middlewares and 2 auth-service routes,
`PLATFORM_JWT_SECRET || "platform_fallback_secret"` (super-admin auth), OAuth `state` keys defaulting to
`"dev-state-secret"`, and cold-email tracking/unsubscribe keys defaulting to `"fallback_track_secret"`.
Any container started without the variable accepted tokens anyone could sign. Found in the CAL-003 review.

**Acceptance criteria**
1. No secret in `services/`, `bundles/` or `shared/src` defaults to a string literal; a CI test enforces it.
2. A missing tenant or platform secret makes auth fail closed (HTTP 500, nothing verified with a default).
3. Services and bundles refuse to start without the secrets they need.
4. OAuth `state` and tracking-hash verification return "invalid" (never throw, never use a default) when misconfigured.
5. Cold-email unsubscribe links verify at `/api/email/unsubscribe` whether or not `COLD_EMAIL_TRACK_SECRET` is set.
6. The dev stack still starts: every service that now requires `NEXTAUTH_SECRET` gets it in `docker-compose.yml`.

## Technical plan

**Approach.** Keep each service's own middleware (no shared-package change): replace the module-level
constant with a request-time read and a 500 guard; remove the unused constant in `auth.ts`; read OAuth-state and
tracking keys through small functions that throw when unset, with verify paths catching that and failing closed.
Add a boot check before `app.listen` in 9 service entry points and the 3 production bundles.

**Found while implementing.**
- *Unsubscribe bug (compliance).* `coldEmailRender.ts` signed unsubscribe JWTs with `COLD_EMAIL_TRACK_SECRET`
  (when set) but `emailCompliance.ts` verifies with `NEXTAUTH_SECRET`. `.env.production.example` and the onboarding
  checklist tell operators to set `COLD_EMAIL_TRACK_SECRET`, which would have broken every cold-email unsubscribe
  link. Production compose doesn't pass that variable through yet, so it worked by accident. Fixed: unsubscribe
  tokens are always signed with `NEXTAUTH_SECRET`.
- *Dev compose.* `notification-service` had no `NEXTAUTH_SECRET`, `DATABASE_URL` or `REDIS_URL` in
  `docker-compose.yml`, so in dev it ran on the fallback secret and rejected every real token. Added all three. Its
  dev Dockerfile also can't install `@callora/shared` (single-folder build context) → CAL-024.
- `calling-service` OAuth state fell back to `PLATFORM_JWT_SECRET`, mixing the two auth planes. Removed.

**Tests.** Root guard test (literal fallbacks + the four known strings); auth-service: missing secret → 500 even for a
fallback-signed token; notification-service (first tests in that service): unsubscribe round-trip with and without
`COLD_EMAIL_TRACK_SECRET`, forged tokens rejected, render refuses without a secret, tracking hashes round-trip and
fail closed.

**Rollback.** Revert the PR. Deploy risk: a container missing `NEXTAUTH_SECRET` / `PLATFORM_JWT_SECRET` now exits at
start. Production compose files already pass both to every bundle that needs them.

## Log
- 2026-11-28 product-owner: spec written from CAL-003 security finding #1
- 2026-11-28 architect: technical plan written
- 2026-11-28 backend-dev: fallbacks removed in 13 places; fail-closed guards; boot checks in 9 services + 3 bundles; unsubscribe signing fixed
- 2026-11-28 devops: notification-service gets NEXTAUTH_SECRET, DATABASE_URL, REDIS_URL in dev compose
- 2026-11-28 qa: root guard test + 10 new tests (auth 1, notification 9); 5 notification tests fail on the old code; guard fails when the old ghl.ts is restored
- 2026-11-28 security-reviewer: PASS
