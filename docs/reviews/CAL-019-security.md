# CAL-019 — security review

Branch `cal-019-no-fallback-secrets` vs `main`. Reviewer: security-reviewer · 2026-11-28

**Verdict:** PASS

1. **Fallbacks removed.** No `process.env.*SECRET*`/`*KEY*`/`*TOKEN*` read defaults to a literal anywhere in
   `services/`, `bundles/` or `shared/src` (the root guard test scans for it; the only pattern match left is
   `SECRETS_BACKEND`, a backend selector, explicitly allowed).
2. **Fail closed.** Tenant `requireAuth` (8 services), auth-service `/me` and platform auth return 500 before
   calling `jwt.verify` when the secret is missing — no code path verifies with a default. `signPlatformToken` throws
   instead of signing with a public key. OAuth-state and tracking-hash verifiers return null/false when unconfigured.
3. **Auth planes.** `calling-service` no longer falls back to `PLATFORM_JWT_SECRET` for tenant OAuth state.
4. **Compliance.** Cold-email unsubscribe tokens are now signed with the same key the unsubscribe endpoint verifies
   with, so unsubscribe works with the documented production config. Rendering refuses to send links when no key is set.
5. **Availability.** Boot checks make a misconfigured container exit at start (visible at deploy) rather than serve
   500s. Production compose (`compact`, `tiny`) passes `NEXTAUTH_SECRET` to edge/core/io and `PLATFORM_JWT_SECRET` to
   edge; dev compose now passes `NEXTAUTH_SECRET` to notification-service. No gap found.

**Notes (no action needed for merge)**
- OAuth-state signature comparison uses `!==` rather than a constant-time compare. Low risk (HMAC over a short-lived,
  org-bound state), worth tidying in CAL-022.
- Production compose doesn't pass `COLD_EMAIL_TRACK_SECRET` into the io bundle, so tracking hashes use
  `NEXTAUTH_SECRET`. Safe; passing it through is CAL-025 (prod compose change, needs approval).
