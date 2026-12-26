# CAL-170 — security review

Branch `cal-170-log-tokens` (3c0329d) vs `origin/main` (961856e). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-170-log-tokens.md`

**Verdict:** PASS WITH NOTES

Tokens in the query of a link no longer reach Caddy's two logs. Nothing in this change is unsafe. Two notes matter: a running Caddy won't pick the change up from a normal deploy (finding 1), and API keys sent in a header of our own are still logged, as before (finding 2).

Only `Caddyfile`, the plan and a test changed. No off-limits file (domains untouched), migration or dependency.

## Findings
**1. Medium, at deploy: a running Caddy keeps the old settings.** `.github/workflows/deploy.yml:147,173`, `docker-compose.prod.yml:41`.
The deploy replaces the file with `git reset --hard` and then runs `up -d`. That doesn't recreate a container whose own definition is unchanged, and Caddy doesn't watch its file (*from my knowledge of Docker and Caddy, not run*). Tokens would go on being logged although the change is merged. A first start on a new server is fine.
Fix: after the deploy, `docker compose -f docker-compose.compact.yml -f docker-compose.prod.yml up -d --no-build --force-recreate caddy`. A plain reload may read the old copy of the file. Recreating the container also deletes its old log files, which hold the earlier tokens; copies made elsewhere remain. Add this to the plan's "At deploy".

**2. Medium, older: two credentials in headers are still logged.** `Caddyfile:23-27` and `:102-106`.
Caddy hides only `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` by itself (*from my knowledge of Caddy, not run*). These two pass through it from outside:
- `X-API-Key`, a customer's key for `/api/v1` (`services/lead-service/src/middleware/apiKeyAuth.ts:64`). It works until revoked.
- `X-Cold-Email-Admin-Token`, for `/api/cold-email/admin` (`services/notification-service/src/middleware/platformAdmin.ts:23`).

*Scenario:* someone who can read the log copies a customer's key and reads or changes that customer's data through the API. Using `Authorization: Bearer` avoids it.
Fix, in both blocks: `request>headers>X-Api-Key delete`, `request>headers>X-Cold-Email-Admin-Token delete`, and the same for `X-Internal-Token`, which should never come from outside. Small enough for this branch; otherwise a backlog item before go-live.

**3. Low: the test wouldn't notice `log_credentials`.** `tests/caddy-log-tokens.test.ts`.
That one word makes Caddy log cookies and `Authorization` in full. With it added, all 4 tests still pass (*run*). Fix: expect the file not to contain it.

**4. Low, older: the tracking code is in the path.** `services/notification-service/src/routes/coldEmailTracking.ts`, `/track/open/:sendId/:hash` and `/track/click/:sendId/:hash`.
Someone with the log can fake opens and clicks for that email, and use its click link to redirect to any address (`?u=` isn't signed). It gives no access to data.

## Answers
**1. Can a token still reach Caddy's log?**
- **Query:** no. Everything from the first `?` goes, also with a second `?` (*pattern run in Node; the main session ran it in Caddy*).
- **Other headers:** finding 2. `Origin` has no path. Next.js removes the query from its own router header (*read in 16.1.0*). The webhook signatures of Stripe, Vapi and GHL are logged, but they are signatures over one message, not keys. Nothing in our setup adds `X-Forwarded-Uri`.
- **Response headers:** `Location` is covered. Next.js also puts redirects in `x-action-redirect`; the only one with a query is `/admin/login?error=…`, no token.
- **Other loggers:** only these two exist, and Caddy's own loggers all write to the default one. Neither is set to debug.
- **Path:** only finding 4. No page or other route takes a login, reset or API token in its path.
- **Rewrites:** there are none, so no second form of the address.
- **Encoded `%3F`, or a token after `#` or `;`:** stays in the log (*pattern run*). None of our links look like that, and a reset link mangled to `%3F` doesn't open the page. Not a finding.

**2. Other places that log full addresses** (*read*). None found in production.
- **Services and `edge`:** no request logger, and the proxies have no logger set.
- **Frontend:** nothing in our code logs addresses.
- **Sentry:** its filter cuts everything after `?` or `#`, in all three copies.
- **OpenTelemetry:** its automatic tracing would record full addresses, without a filter (`shared/src/observability/otel.ts`, `services/api-gateway/src/observability.ts:11`). Only the separate services start it, not the production bundles. Low, older: filter it before anyone turns it on there.
- **Not checked:** `mmwss-web`, which Caddy also serves; its code isn't in this repository.

**3. Other changes in the Caddyfile:** none. Domains, routes, headers, timeouts, output and level are the same.

**4. Anything lost for operations?** No. Nothing in `docs/ops`, `docs/deployment` or `scripts` reads the query from the log. `docker compose logs caddy` still shows certificate errors (`DEPLOY_PROD.md:271`). What goes is the query of ordinary requests, such as filters and page numbers, when looking into a problem.

## What I ran
- The branch's test in a temporary copy, now deleted: 4 pass. Of 8 changes to the Caddyfile, 7 were noticed; the eighth is finding 3.
- The pattern on seven addresses, in Node.

Not run: Caddy and Docker (as agreed; the main session ran the real file), a deploy, the rest of the test suite.

## Summary
The change does what it says and can be merged. When it goes to a server where Caddy already runs, recreate that container, or nothing changes. Before go-live, also keep the two credential headers out of the log; it takes a few more lines in the same place.

## After the review (main session, 2026-12-25)
- **1:** in the plan under "At deploy". **2 and 3: fixed**, and checked in the real Caddy with made-up keys. **4:** left as it is.
