# CAL-068 — security review

Branch `cal-068-ghl-open-routes` vs `origin/main` (210e92e..5881d2f; removal d5c2760, tests a71f9cc). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-068-ghl-open-routes.md`, D-009. Origin: `docs/reviews/CAL-061-security.md` finding 3.

**Verdict:** PASS WITH NOTES

Both routes are gone everywhere, and nothing still needed was deleted. This branch adds no finding. Findings 1 to 6 pre-date it. Findings 1 and 2 are High,
sit in the same file, need no login and should be fixed before go-live.

## Verified independently
- **Real processes.** Clean build in a scratch copy, scratch Postgres 17 (pgvector parts stubbed) and Redis, outside connections blocked. I ran `core`, `edge`,
  `io`, crm-service, campaign-service and the standalone gateway, plus the old `core` and `edge` from `origin/main` as a control. All stopped by PID and deleted.
- **Another agent's `pkill`.** It ran at about 08:01. All my processes started at 08:03:30 or later, so it affected nothing. Each crash below has its own error in the log.
- **Tests.** `npm run test:all`: 11/11 workspaces pass, 1323 tests. No `.skip`, `.only`, `.fails` or `.todo` in the new files.
- **Scope.** No migration, `shared/`, dependency, `.env*` or CLAUDE.md §7 file changed.

## Criterion 4
- **Old code.** With only a location id, the embed route returned the org name. The workflow request answered 202, wrote a contact, two `GhlSyncEvent` rows and org A's lead in org B's
  campaign, then killed `core`: BullMQ threw `Custom Id cannot contain :`. That confirms D-009's "read, not run", and it was another one-request crash.
- **New code.** Every form of both requests in criteria 1 and 2 returned 404 from `core`, crm-service, `edge` and the gateway. Row counts and queue keys did not change.
- **Still working.** `/api/ghl/connection` returns 401 without a login and, through `edge`, the connection with one. `/api/ghl-oauth/callback` returns 400 without a code,
  except through the standalone gateway, where it is 404 (finding 4).

## Path tricks
21 forms of each path on all four: case, trailing and double slashes, encoded dash and slashes, `..`, `;x`, `%00`, absolute URL, and the path nested under `/api/ghl`, `/api/ghl-oauth`,
`/api/email`, `/api/v1` and `/api/webhooks`. The results were 404, or 401 from a router that needs a login. Six POST forms through the gateway timed out (finding 4), and those also wrote
nothing. `/api/ghl` does not match the removed names. Deleting the handlers was the right fix: the gateway strips prefixes, so removing only its proxies would have left a way in.

## Nothing else used it
`/internal/enqueue-call` was that router's only route, and `ghlPublic.ts` its only caller. No reference to it, either prefix, the page or `GHL_EMBED_SECRET` remains outside the tests.

## The plan's SQL
Correct: it found the row the old route wrote. Raw SQL also sees soft-deleted leads. `Contact` and the default campaign always got the location's own organisation, and
`/internal/call` refuses a lead from another organisation, so no other table needs the same check. Add one query, because the event survives if the lead is deleted or moved:
`SELECT e.id, e."organizationId", c."organizationId" FROM "GhlSyncEvent" e JOIN "Campaign" c ON c.id = e."payloadJson"->>'campaignId' WHERE e."eventType" = 'workflow.trigger-call' AND c."organizationId" <> e."organizationId";`
Any `workflow.trigger-call` row at all shows the route was used. Reads through the embed route left no row, so they can't be ruled out this way.

## Findings (all pre-existing)
**1. High: one request without a login still crashes `core`, and another crashes `io`.** `services/crm-service/src/routes/ghlPublic.ts:32` passes `state` to `verifyState` outside the `try`.
`GET /api/ghl-oauth/callback?code=a&state=a&state=b` through `edge` makes `state` an array, `token.split` throws, and `core` exited. `/api/calendar-oauth/callback` did the
same to `io` (`services/calling-service/src/routes/callConfig.ts:35`). Fix: add both to CAL-067 as test cases, and accept only string parameters.

**2. High: script injection on the app's own domain.** `ghlPublic.ts:30` and `callConfig.ts:32` put `error` into an HTML response unescaped. Through `edge`,
`?error=<script>alert(1)</script>` came back intact as `text/html`, with no content security policy. Caddy serves the API and the app on one domain, and the session endpoint returns the
login token (`frontend/src/lib/auth.ts:188`), so a clicked link could take over an account (last step read, not run). Fix: a fixed message sent as plain text, or a redirect with a code.

**3. High once the webhook is exposed (CAL-028): an unsigned webhook crashes the process.** `ghlPublic.ts:81` hashes `req.body` outside any `try`. When it is not a buffer, it throws. With
`GHL_WEBHOOK_SECRET` set and any signature header, a JSON body killed `core` (the known parser order), and an empty body killed crm-service, also through the gateway.
`edge` returns 404 today, so `core` is safe until that proxy is added. Fix with CAL-028: check for a buffer first, and mount the webhook before the campaign app.

**4. Medium (standalone gateway, used only in `docker-compose.yml`): it exposes `/internal`.** `services/api-gateway/src/index.ts:198` lets the proxy drop the mount path. Without a login,
`/api/email/internal/templates` and `/api/platform/internal/rate-limit/...` answered. With org A's login, `/api/billing/internal/spend-cap/org-b` returned org B's caps. The same
stripping breaks normal routes such as the OAuth callback, and JSON POSTs hang because the body is not re-sent. Fix: copy `edge`'s `tenantProxy`, or retire this gateway.

**5. Medium: GHL tokens are stored in plain text and outlive a GDPR deletion.** `ghlPublic.ts:44-45` writes both tokens as received, although the schema comment says "encrypted at rest in
prod". `privacy.ts` never mentions GHL, so the connection and sync events, which can hold message text, stay (read, not run). Fix: encrypt them, and delete both on erasure.

**6. Medium: the OAuth `state` is not tied to the browser that started it.** `ghlPublic.ts:32-46`. Someone can start a connection in their own org and send the link to a GHL user. If that
user approves, their location's contacts sync to the sender's org (read, not run). Fix: bind `state` to a one-time cookie. The calendar callback uses the same design.

Smaller, for the backlog: `ghlLocationId` is not unique, so with two orgs on one location the webhook picks either (`ghlPublic.ts:114`). The compact stack sets no `CRM_SERVICE_URL`, so `io` can't
push call notes or bookings to GHL (read).

## Other `/internal` routes with no login (backlog only)

| Service | Routes |
|---|---|
| calling | `numbers/provision`, `/release`, `/pool`, `/pool/:id/rotate`, `GET numbers/:orgId`, `provision-number`, `call`, `outreach-call`. Checked only if `INTERNAL_SERVICE_TOKEN` is set, and no compose file sets it |
| lead | `qualify`, `scrape` (Gemini and Places cost; `scrape` does not check that `campaignId` belongs to the org) |
| billing | `spend-cap/check`, `GET spend-cap/:orgId`, `usage/report` |
| notification | `GET templates`, `send-email`, `outreach/call-result` |
| crm | `ghl/push/call-log`, `ghl/push/booking` |
| platform | `rate-limit/:orgId/:bucket`, and `/increment` |

- **Edge.** It proxies none of them. It serves the platform ones itself: `POST :4000/internal/rate-limit/org-b/calls_minute/increment` returned 200. Caddy sends only `/api/*` to `edge`, so this
  is not public. Low.
- **Standalone gateway.** It can reach them by path (finding 4). I confirmed four. JSON POSTs hang, so I did not get one through.
- **Fix.** Require the token everywhere, and refuse to start without it.

## "Rebuild later": what to add
- **Consent.** The old route recorded none on the lead, and calling-service refuses calls without it. Define what consent evidence GHL must send, or the feature can't call.
- **Organisation status and sandbox mode.** The route has no tenant login, so it must refuse suspended, cancelled and past-due organisations itself.
- **Queueing.** Do not bring back an unauthenticated `/internal` route.
- **Token lifetime.** GDPR deletion must also remove the token, and it must never be logged.

## Not verified
- Criterion 6: I did not build the frontend. I confirmed only that the page is deleted and nothing refers to it.
- Docker, Caddy, the live server and real HighLevel behaviour. Whether either route was ever used on a real database.

## Summary for the human
CAL-068 is safe to merge. The two open GoHighLevel routes are gone in every setup I ran, and the rest of the integration still answers. On the old code I confirmed that a
stranger could read an organisation's name, put a lead in another customer's campaign, and crash the main backend. Two similar problems remain in the code that stays: a single
link can still crash the backend, and a crafted link can run a script on your domain. Please have both fixed before launch: the first fits CAL-067, the second needs its own
item. Run the two database queries above on any database that has served the old route.
