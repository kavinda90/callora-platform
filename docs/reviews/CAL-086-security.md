# CAL-086 and CAL-072 — security review

Branch `cal-086-metrics-memory` vs its merge base with `origin/main` (712e2fe..a78c600; code 9700976, 05891d9, 57cd747, c3a71ff). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-086-metrics-memory.md`. Origin: `docs/reviews/CAL-067-security.md` findings 1 and 3, `docs/reviews/CAL-061-security.md` finding 5.

**Verdict:** PASS WITH NOTES

The memory attack is closed, and sign-in is limited at least as tightly as before. The three problems this change adds are Low and don't block the merge.

## Verified independently
I ran the built `edge` (its `dist`, the same as a fresh compile) on my own port with dummy settings, a scratch Redis, a stand-in for `core` and `io`, and no database. For the comparisons,
the old `edge/src/index.ts` ran beside it.
- **Criterion 5: met.** 100,000 different paths, a third each answered 401, 404 and 429: heap 20.2 MB after 25,000 and 20.3 MB after 100,000, resident memory 201 to 202 MB, 6 label sets throughout.
- **Other ways to grow memory.** None is unbounded.

| Tried | Result |
|---|---|
| 20,000 requests with random mount-path case | 54 label sets, one per mount and status |
| 20,000 with encoded paths, `//`, bad escapes or a full URL | no new label sets |
| 33 methods on 56 mounts, five kinds of request each | 2,941 label sets, heap up 3 MB, `/metrics` 4.3 MB in about 35 ms. No raw path in any label |
| 20,000 different forged tokens from one address | 120 got 401, 19,880 got 429; heap flat |
| 20,000 with unknown methods and random or long headers | 400, heap flat |
| 100,000 IPv6 /56 networks | about 290 bytes each per limiter. The one-minute limiter gave it back within 2 minutes; the login limiter keeps it for 15 to 30 |

- **c3a71ff.** The saved label is the matched mount path in lower case plus the route pattern, or `<mount>/*`, or `unmatched`. It could hold request input only if a mount path had a parameter. I searched every
  `.use(` in `services/` and `bundles/`, and none has one.
- **Rate-limit keys.** Forged, not-yet-valid and unsigned tokens, and signed ones whose user id is a number, list, object or empty, count by address. An unsubscribe-link token, signed with the same secret, does too. A 9,000-character
  id and `__proto__` work as ordinary keys. A user id that looks like an address can't collide, because of the `user:` prefix. Only our own code can sign such ids.
- **Not used to authorise.** `rateLimitUser` is called only by the two `keyGenerator` functions.
- **One organisation with many users: low risk.** Registration is the only code that creates a user, and it makes a new organisation each time, so today an organisation has one. Look again when invitations are built. Quota
  is counted per organisation, not by this limiter.
- **Sign-in.** Tenant sign-in: 200 attempts, then 429. Platform sign-in: 60 a minute, also from a private address, plus the 200 limit for public ones. Password reset has the tenant limit. Case, trailing or
  double slashes and full URLs don't avoid it. There is no 2FA route yet; anything under `/api/auth` gets the login limit.
- **Routes before and after (38 requests, side by side).** Every status is the same. `/api/me`, `/api/developer` and `/api/audit-log` moved from 200 per 15 minutes to 120 a minute. Only paths that match no route, and `/internal`,
  lost their limiter. The auth and platform apps were also mounted without a path before, so the same requests reach them.
- **Refused origins.** 500 requests: 403, no log bytes, and `callora_errors_total` stayed empty. An allowed preflight still works.
- **`expose: true` in Sentry.** Nothing important is hidden. In our code only the two CORS callbacks set it; otherwise it comes from Express's own 4xx errors, such as bad JSON. It also stops Sentry receiving the malformed body.
- **Tests and scope.** qa's 159 tests pass, with no `.skip`, `.only`, `.fails` or `.todo`. No migration, dependency, `shared/src/prisma/` or CLAUDE.md §7 file changed.

## Findings added by this change
**1. Low: an old token can use up its owner's allowance.** `services/api-gateway/src/middleware/tenantAuth.ts:25-27`. The key is the user id alone, and the check doesn't know whether the token was revoked. Someone with a
stolen token can send two requests a second, and the owner gets 429 on every page, even after a password reset, until the token expires (up to 7 days). Run: 120 requests with the old token, then the
new session got 429 from another address. Fix: add the token's `tokenVersion` to the key, so a reset separates the two.

**2. Low: some requests to `edge` are parsed before they are limited, or never counted.** `bundles/edge/src/index.ts:223-228`. The auth app's JSON parser now runs before the tenant limiter.
- Malformed JSON to `/api/leads` got 400 for all 400 requests from one address; before, 429 after 200.
- Over the limit, a 98 KB body costs 0.66 ms of processor time instead of 0.10 ms.
- Paths that match no route are no longer limited. They cost little, and nothing is stored or logged.

One address would need over 1 Gbit/s to fill one core this way. Fix, any time: put a loose limiter by address on `/api` before the auth app, skipping private addresses.

**3. Low: a user can get a second allowance.** `services/api-gateway/src/middleware/tenantAuth.ts:25` checks everything after `Bearer `, but `shared/src/auth/index.ts:116` reads only up to the next space. With
`Bearer <token> x` the limiter counts by address, while the service accepts the token. Run on `/api/me/status`: 120 more requests after the user's own were used up. Each address gives one more, which is
what everyone had before. It works only where `tenantAuth` doesn't run first. Fix: read the token the same way in both.

## Older problems
**4. Low in production: `/internal/rate-limit/:orgId/:bucket` has no login** (`services/platform-service/src/routes/internal-rate-limit.ts:16,30`). It doesn't need fixing here.
- `Caddyfile` sends only `/api/*` to `edge`. `docker-compose.compact.yml` publishes the port on 127.0.0.1 only, and the tiny file doesn't publish it. Four `/api/../internal` forms sent straight to `edge` got 404.
- Nothing in the compact setup reads these counters; only the standalone gateway does.
- The old limit was an accident, and 60 a minute didn't stop anyone from filling another organisation's 30-call counter. The real fix is the internal token in **CAL-082**. Name this route there.

**5. Info: limiter memory for IPv6.** A caller would need millions of /56 networks to matter, and a normal customer range has 256 or fewer. No action.

## Backlog rows
CAL-088, CAL-089 and CAL-090 are accurate, and their line numbers are right. Suggested additions:
- **CAL-088:** in `edge`, `/api/ghl-webhook` and `/api/cold-email/inbound/resend` return 404. `/api/email/webhook/resend` reaches `io`, but only after its body was parsed as JSON.
- **CAL-089:** when no lead has exactly that phone text, the consent check is skipped (`services/calling-service/src/services/vapi.ts:228-235`). The number is compared before it is normalised, so another format is enough.

## Not verified
- Caddy, Docker, the live server, real Sentry, and a real database: accepted sign-ins and `/api/me` answers past the token check were not seen (503 without one).
- Memory in the built `core`, `io` and single services, and the gateway as a real process. qa's tests cover their labels and limits.
- I did not repeat the full test run or qa's mutation tests. CAL-089 and CAL-090 were read, not run.

## Summary for the human
This branch is safe to merge. Nobody can fill `edge`'s memory with made-up addresses any more: 100,000 of them left it unchanged. Customers no longer share one allowance, and guessing passwords is as limited as before, for customers and
for platform staff. Three small gaps are worth a follow-up item: a stolen token can keep its owner blocked after a password reset, malformed requests to `edge` aren't counted, and a user can get one extra allowance.
The internal counter route can wait for CAL-082, because the internet can't reach it.
