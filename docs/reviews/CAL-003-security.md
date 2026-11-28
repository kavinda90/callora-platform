# CAL-003 — security review

Branch `cal-003-auth-tests` vs `main`. Reviewer: security-reviewer · 2026-11-28

**Verdict:** PASS

## The diff

Test-only: `services/auth-service/src/__tests__/**`, `services/auth-service/vitest.config.ts`, a `test` script
in `services/auth-service/package.json`, plus docs. No production code, dependencies or config change.

- Test secrets (`test-nextauth-secret-…`, `test-pepper`) exist only in `vitest.config.ts` and are not valid anywhere else.
- The tests bind to `127.0.0.1` on a random port and stub all outbound `fetch`; nothing leaves the machine.
- Mutation check: 10 deliberate regressions (removing `used:false`, the expiry filter, the tokenVersion bump,
  the revocation check, the verified-email check, the suspended-org block, the ADMIN role gate, org scoping
  on key revocation, reset-email enumeration, the login verified check) — each one fails at least one test.

No findings in the diff.

## Findings in existing code surfaced while writing the tests (not introduced here)

### 1. Medium (high impact, needs misconfiguration) — hard-coded fallback JWT secrets
`process.env.NEXTAUTH_SECRET || "fallback_secret"` in the `requireAuth` middleware of auth, campaign, lead,
calling, crm, billing, notification and analytics services (`src/middleware/requireAuth.ts:5`), plus
`services/auth-service/src/routes/auth.ts:21` and `src/routes/me.ts:26`;
`PLATFORM_JWT_SECRET || "platform_fallback_secret"` in `services/platform-service/src/middleware/platformAuth.ts:6`;
OAuth state secrets default to `"dev-state-secret"` in `crm-service/src/routes/ghl.ts:32` and
`calling-service/src/routes/callConfig.ts:78`.
**Scenario:** any container started without the env var accepts tokens anyone can sign with the public
string. The gateway's `tenantAuth` has no fallback, but `/api/auth`, `/api/me`, `/api/ghl-oauth`,
`/api/ghl-workflow`, `/api/ghl-embed`, `/api/calendar-oauth` and `/api/webhooks` are proxied without it, and in
the compact bundles services verify in-process. With the platform fallback, that is super-admin access.
**Fix:** use `verifyTenantToken` / `verifyPlatformToken` from `@callora/shared` (they throw when the secret is
missing) and fail at boot if required secrets are unset. → **CAL-019**

### 2. Medium — role changes don't revoke sessions
`campaign-service/src/routes/settings.ts:195` updates `role` without bumping `tokenVersion`, and role checks
(e.g. `auth-service/src/routes/developerKeys.ts:73`) trust the `role` claim in the JWT. Tokens live 7 days.
**Scenario:** an admin demoted to VIEWER keeps creating/revoking API keys (and any other ADMIN-gated action)
until their token expires. **Fix:** increment `tokenVersion` on role change (and on removal from an org).
→ **CAL-021**

### 3. Medium — password-reset tokens
`auth-service/src/routes/auth.ts`: tokens are stored in plain text (a DB read gives working reset links), and
issuing a new token or completing a reset does not invalidate the user's other outstanding tokens. The
single-use check is read-then-update, so two concurrent requests with one token can both succeed.
Documented by two `it.fails` tests in `passwordReset.test.ts`. **Fix:** store `sha256(token)`, mark all of the
user's unused tokens used on reset, and consume with `updateMany({ where: { id, used: false } })` checking
`count === 1`. → **CAL-020**

### 4. Low — internal error messages returned to clients
`register` and `login` return `error.message` on 500. Prisma errors can include table/constraint names.
**Fix:** log the error, return a generic message. → **CAL-022**

## Summary

The branch only adds tests and is safe to merge. The tests now pin down login, token revocation, password
reset and role checks, so the fixes in CAL-019/020/021 can be made with a safety net. CAL-019 and CAL-021
are cheap and worth doing before launch.
