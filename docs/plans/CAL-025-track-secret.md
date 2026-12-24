# CAL-025 — Pass COLD_EMAIL_TRACK_SECRET into the notification containers

needs-approval: yes (production compose) · type: ops · owner: devops · services: notification (config only)

## Spec

**Problem.** Operators are told to set `COLD_EMAIL_TRACK_SECRET` (`docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:75`), but no compose
file passes it into a container. `trackSecret()` (`services/notification-service/src/lib/coldEmailRender.ts:29-33`) therefore
falls back to `NEXTAUTH_SECRET`, so tracking links and reply tokens are signed with the tenant JWT key. Services that run
notification code, and lack the variable:

| File | Service |
|---|---|
| `docker-compose.compact.yml` | `io` (environment block `:148-176`) |
| `docker-compose.tiny.yml` | `io` (`:122-131`) |
| `docker-compose.yml` | `notification-service` (`:312-326`) |

**User story.** As the operator, the tracking key I set is the key in use, and rotating the login secret does not break email
links and reply matching.

**Acceptance criteria**

Run each check from the repo root with `--env-file /dev/null`, so no real `.env` is read, and dummy values only. Warnings about
other unset variables are not part of these checks.

1. `COLD_EMAIL_TRACK_SECRET=dummy-track docker compose --env-file /dev/null -f <file> config` exits 0 and shows
   `COLD_EMAIL_TRACK_SECRET: dummy-track` on the service in the table, for each of the three files.
2. `env -u COLD_EMAIL_TRACK_SECRET docker compose --env-file /dev/null -f <file> config` exits 0 for each file, shows the variable
   as an empty string on that service, and prints no warning naming `COLD_EMAIL_TRACK_SECRET` (use the
   `${COLD_EMAIL_TRACK_SECRET:-}` form, as `COLD_EMAIL_REPLY_DOMAIN` does).
3. No other service in any of the three files receives the variable.
4. `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:94` no longer calls CAL-025 "key rotation". It says that CAL-025 passes the dedicated
   key into the containers, that the key must be set and deployed **before** `COLD_EMAIL_REPLY_DOMAIN`, and that changing it
   later stops old tracking links and reply tokens from verifying.
5. The same checklist says to use a freshly generated value (`openssl rand -hex 32`), never a template placeholder.
6. The diff touches only the three compose files, that checklist, `docs/ops/DEPLOY_PROD.md` (added after the security review, N2)
   and factory docs. No application code.

An empty value needs no new test: `||` treats it as unset, so the fallback to `NEXTAUTH_SECRET` applies.

**Operational effect when a key is first set and deployed**
- Signing and checking switch to the new key. Click links in already-sent emails return 404
  (`routes/coldEmailTracking.ts:70-72`), so the recipient sees a broken link. Old open pixels still load but are not counted.
- Outstanding reply tokens stop verifying, so those replies are unmatched and do not stop their sequences
  (`docs/reviews/CAL-032-security.md` finding 2).
- The product is not live, so nothing real should be outstanding. Set the key before the first real send, and always before
  `COLD_EMAIL_REPLY_DOMAIN`. This is a go-live gate of CAL-030.
- Unsubscribe links are unaffected. Their tokens are deliberately signed with `NEXTAUTH_SECRET` (`coldEmailRender.ts:35-44`) and
  must stay that way.

**Out of scope**
- Key rotation or overlapping keys (key ids in tokens).
- `.env.production.example` and every other `.env*` file, `.github/workflows/deploy.yml`, `Caddyfile`, application code.
- Setting the value on the VPS or deploying. Both are the human's.

**Compliance / security notes**
- Separates email-link signing from tenant JWT signing. The value is a secret: never commit, log or echo a real one.
- `.env.production.example:76` already lists the variable with a placeholder. Until now it was ignored. After this change, a
  placeholder copied into the real `.env` becomes the signing key, and it is public in the repo, so tracking hashes and reply
  tokens could be forged. Manual step before deploy (human): confirm the value on the VPS is a generated one.
- No change to compliance checks, auth or unsubscribe handling.

## Technical plan

Config only, one task, owner devops. No schema, dependency or application change.

1. Add `COLD_EMAIL_TRACK_SECRET: ${COLD_EMAIL_TRACK_SECRET:-}` to the three services in the table, next to
   `COLD_EMAIL_REPLY_DOMAIN` where that exists, with a one-line comment (empty = falls back to `NEXTAUTH_SECRET`).
2. Correct `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md` per criteria 4 and 5.
3. Run criteria 1-3 for all three files and record the results in the log.

Rollback: revert the commit. Links and tokens signed with the dedicated key then stop verifying.

## Log
- 2026-12-24 product-owner: spec
- 2026-12-24 main session: technical plan (config only, no architect run)
- 2026-12-24 devops: passed COLD_EMAIL_TRACK_SECRET into io (compact, tiny) and notification-service (dev), corrected the onboarding checklist; criteria 1-3 pass for all three files with Docker Compose v2.33.1 (exit 0; dummy-track when set, empty string and no warning naming it when unset; no other service receives it); no containers started (a9108e6)
- 2026-12-24 qa: no separate run (no code changed); main session reran criteria 1-3 on all three compose files, all pass
- 2026-12-24 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-025-security.md)
- 2026-12-24 main session: N1 and the docs half of N2 fixed (4d93814); N2 startup guard, N3 and N4 to be filed as backlog items
