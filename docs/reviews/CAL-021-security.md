# CAL-021 — security review

Branch `cal-021-role-change-revokes` vs `main`. Reviewer: security-reviewer · 2026-11-28

**Verdict:** PASS

- **Fix is correct:** `services/campaign-service/src/routes/settings.ts` now increments `tokenVersion` on any
  role change; every service's `requireAuth` rejects tokens whose `tokenVersion` differs, so the demoted
  (or promoted) user's existing JWTs stop working immediately.
- **Tenant isolation unchanged:** the target is still looked up with `findFirst({ id, organizationId })`
  before the update; cross-org targets get 404 (tested).
- **No new exposure:** the response `select` still excludes `tokenVersion` and the password hash (tested).
- **Self-demotion:** an admin who demotes themselves (when not the last admin) is logged out — intended.

**Note:** until CAL-023 lands, a revoked user sees an API error in the tenant app rather than being sent to
login. That's a UX gap, not a security gap: the old token is rejected server-side either way.
