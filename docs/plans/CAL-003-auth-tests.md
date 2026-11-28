# CAL-003 — auth-service tests

needs-approval: no · type: tech-debt · owner: qa · services: auth-service

## Spec

**Problem.** auth-service issues and checks every tenant login token but has zero tests. A regression in
login, token revocation or password reset would ship silently and is an account-takeover risk.

**User story.** As the platform owner, I want the security-critical auth paths covered by fast tests that
run in CI, so a change that weakens auth fails the build.

**Acceptance criteria**
1. Login: valid credentials return a JWT signed with `NEXTAUTH_SECRET` carrying userId, organizationId,
   role and tokenVersion, and the response never includes the password hash.
2. Login: wrong password and unknown email return the same 401 (no account enumeration); an unverified
   email returns 403 `EMAIL_NOT_VERIFIED`.
3. `requireAuth` rejects: missing header, wrong-secret token, expired token, revoked token (tokenVersion
   mismatch), token signed with the old `"fallback_secret"` while a real secret is set; returns 403 for
   unverified email and 402 for SUSPENDED / CANCELED orgs.
4. Forgot password: unknown email gets the same 200 response, with no token created and no email sent;
   a known email gets a single random token that expires in about 1 hour.
5. Reset password: valid token → password stored as a bcrypt hash, `tokenVersion` incremented, token marked
   used; reused, expired or unknown token → 400; weak password → 400 with no change.
6. After a reset, a JWT issued before it is rejected.
7. Roles: a MEMBER cannot create developer API keys (403); an ADMIN can.
8. Register: weak password and duplicate email are rejected; success creates a TRIAL org with the user as
   ADMIN and stores only a hash of the email-verification token.
9. Tests run with `npm test -w @callora/auth-service` and in `npm run test:all` (CI), with no database.

**Out of scope.** Fixing weaknesses the tests uncover — they are documented with `it.fails` and logged
as backlog items. DB-backed isolation tests (CAL-002).

## Technical plan

**Approach.** Follow the existing service test pattern (`calling-service`): vitest, `vi.mock("@callora/shared")`
with an in-memory Prisma fake, and the `.js → .ts` alias in `vitest.config.ts`. The real password policy
and token signer are pulled from `shared/src/auth/index.ts` with `vi.importActual` (it only depends on
`jsonwebtoken`), so the tests exercise production rules, not copies. Routes are exercised over real HTTP
(`app.listen(0)` + `node:http`) because the routes themselves call global `fetch` for email, which the
tests stub to capture outgoing notifications.

**Changes by owner**
- qa: `services/auth-service/vitest.config.ts`, `services/auth-service/src/__tests__/**`, and a
  `"test": "vitest run"` script in `services/auth-service/package.json` (test wiring only).

**Schema.** None. **Cross-cutting checks.** Auth plane (tenant JWT), token revocation, password-reset
single-use/expiry, role checks, account-enumeration resistance.

**Tests required.** AC 1–8 above, plus `it.fails` for any weakness found, so it's visible and flips when fixed.

**Risks.** The fake Prisma only approximates `where` filters; the reset-token filter is evaluated by the
fake so a missing `used:false` / `expiresAt` condition would still fail the tests.

## Log
- 2026-11-28 product-owner: spec written
- 2026-11-28 architect: technical plan written
- 2026-11-28 qa: 44 tests in 5 files (login, requireAuth, password reset, roles/API keys, register); 2 it.fails for known reset-token gaps; 10/10 mutation checks caught
- 2026-11-28 security-reviewer: PASS — test-only diff; 4 findings in existing code logged as CAL-019…022
