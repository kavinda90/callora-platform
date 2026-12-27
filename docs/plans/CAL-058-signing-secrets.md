# CAL-058: no start in production with a weak signing secret

`shared/src/signingSecrets.ts`, used by the three bundles and every service that checked its secrets before (`requireSigningSecrets` replaces twelve copies of one loop).

| Setting | Missing | Weak, in production |
|---|---|---|
| `NEXTAUTH_SECRET` (all), `PLATFORM_JWT_SECRET` (edge, platform-service) | refused everywhere, as before | refused |
| `COLD_EMAIL_TRACK_SECRET` (io, notification-service) | allowed: it falls back to `NEXTAUTH_SECRET` | refused |

Weak: under 32 characters after trimming, a placeholder, or fewer than 8 different characters. In production `NEXTAUTH_SECRET` and `PLATFORM_JWT_SECRET` must also differ, because customers' and operators' logins are separate. The log names the setting and the reason, never the value.

Development is unchanged: only a missing secret stops the start. The development gateway (`services/api-gateway`) had no check and has none.

## Deploy
All three bundles; no migration. **Check the three settings on the server first**: with a weak one the containers don't start. A new `NEXTAUTH_SECRET` signs customers out and ends unsubscribe links already sent (`docs/ops/DEPLOY_PROD.md`).

## Checks
`tests/signing-secrets.test.ts`, and the built `edge`, `core` and `io` started with weak, equal and good secrets.
