# CAL-068 — Close the GoHighLevel workflow action and embedded page

needs-approval: approved (removes two features; Kavinda chose "close now, rebuild later" on 2026-12-25, D-009) · type: security · owner: backend-dev, frontend-dev · services: crm, campaign, api-gateway, `bundles/edge`, frontend

## Spec

**Problem.** Two public routes in `services/crm-service/src/routes/ghlPublic.ts` work without authentication.
- `GET /api/ghl-embed/resolve` checks the token only if one is sent (`:204`). A location id alone returns the org's name, recent call names and
  booking notes. It also has no error handling, so `locationId=%00` crashes the process (CAL-061 security review).
- `POST /api/ghl-workflow/trigger-call` checks the signature only if the header is sent (`:285`). A location id and contact id are enough to
  write a contact, lead and campaign. `customData.campaignId` is not checked against the organisation (`:329`), so the lead can be put in
  another tenant's campaign.

Requiring the existing checks would not fix this. HighLevel documents no signature for workflow calls, and nothing it documents produces the
HMAC the embed route checks (HighLevel docs, read 2026-12-25 by the researcher). The workflow action also can't queue a call today:
`services/campaign-service/src/routes/internal.ts:25` builds a job id with three colons, which BullMQ rejects (read, not run).

**User story.** As a tenant connected to GoHighLevel, nobody who knows my location id can read my activity or act on my account.

**Scope**
- Both routes are removed from crm-service itself, so the standalone service, the `core` bundle and anything behind the gateway or edge are
  closed. Remove the code. No switch, and no environment variable may reopen either route.

**Dead, remove** (users checked by search, 2026-12-25)

| What | Where | Other users |
|---|---|---|
| `ghlEmbedRouter`, `ghlWorkflowRouter`, their mounts and comments | `ghlPublic.ts`, `services/crm-service/src/app.ts:11,44-47` | none |
| Gateway proxies for `/api/ghl-workflow`, `/api/ghl-embed` | `services/api-gateway/src/index.ts:291-294` | none |
| Edge proxies for the same | `bundles/edge/src/index.ts:293-294` | none |
| Page `/embed/ghl` (`page.tsx`, `resolve.ts`) | `frontend/src/app/embed/ghl/` | nothing links to it |
| `POST /internal/enqueue-call` | `services/campaign-service/src/routes/internal.ts` (its only route), `app.ts:8,59` | only caller is `ghlPublic.ts:369`. It has no login check and queues calls, so delete the file and both lines |
| `GHL_EMBED_SECRET` | read only at `ghlPublic.ts:205` | none |

**Stays**
- `GHL_WEBHOOK_SECRET`, `getSecret` and `crypto` in `ghlPublic.ts`: used by the webhook route.
- `ingestGhlContact`: used by the webhook route.
- `ghlInternalRouter` (`/internal/ghl/push/call-log`, `/push/booking`), the OAuth callback, `/api/ghl` tenant routes, `/api/ghl-webhook` (CAL-028).
- `CAMPAIGN_SERVICE_URL` in the gateway and in `docker-compose.yml`: used by other routes.

**Existing data: no migration, no deletion, no update.**
- Contacts, leads, campaigns and `GhlSyncEvent` rows written by the workflow route stay as they are.
- A campaign named `__ghl_workflow__` stays, visible under that name with status `RUNNING`, although nothing adds to it or starts it (searched
  the workers, not run). It behaves like any other campaign: the tenant can cancel it, and could start it again after that.
- Because `campaignId` was unchecked, a human should run this once on any database that has served the route. It should return no rows. Any
  rows are a tenant-isolation incident and go to Kavinda; this item does not change them.
  `SELECT l.id, l."organizationId", c."organizationId" FROM "Lead" l JOIN "Campaign" c ON c.id = l."campaignId" WHERE l."organizationId" <> c."organizationId";`

**UI and docs.** I found no text in `frontend/src` (outside the removed page) or `docs/public` or `docs/ops` that tells customers to use either
feature, so none needs changing. `docs/history/CLAUDE_FULL_2026-11.md` describes both and is off limits; D-009 supersedes it.

**For a human (do not edit in this item)**
- `.env.production.example:82` still lists `GHL_EMBED_SECRET`. Remove it, and the value in any real environment.
- `Caddyfile:74-76` says `X-Frame-Options` is left off for `/embed/ghl` and that Next.js middleware sets `frame-ancestors`. The page will be
  gone, and there is no such middleware in the frontend. Whether to block framing of the whole app is a separate devops item.
- If a custom menu link or workflow action was set up in the HighLevel portal, remove it there.

**Parallel work.** CAL-067 changes error handling in every service's `app.ts` and the bundles' `index.ts`. Expect merge conflicts in the crm and
campaign `app.ts` files and possibly `bundles/edge/src/index.ts`. Keep edits there to the lines listed above. CAL-067 moved `locationId`
validation here; removing the route covers it.

**Acceptance criteria**

"No side effects" means: no Prisma call, no `getSecret`, no GHL or other outbound request, no queue job.

1. crm-service `createApp`: `GET /api/ghl-embed/resolve` returns 404 with no side effects for each of: no parameters; the location id of an
   active connection; that id with a correct HMAC token and `GHL_EMBED_SECRET` set; `locationId=%00`. (Test.)
2. crm-service `createApp`: `POST /api/ghl-workflow/trigger-call`, with a well-formed body naming an active location, a contact and a
   `campaignId`, returns 404 with no side effects for each of: no signature header; a correct HMAC with `GHL_WEBHOOK_SECRET` set; a wrong one. (Test.)
3. No switch: a search of `services/`, `bundles/` and `frontend/src/`, excluding tests and build output, finds no `ghl-embed`, `ghl-workflow`,
   `embed/ghl`, `GHL_EMBED_SECRET` or `enqueue-call`. (Manual.)
4. On a running stack, both requests from criteria 1 and 2 return 404 from crm-service or the `core` bundle directly, from the standalone
   gateway and from the `edge` bundle, and no new contact, lead, campaign or `GhlSyncEvent` row appears. (Manual.)
5. campaign-service `createApp`: `POST /internal/enqueue-call` with a valid-looking body returns 404 and nothing is added to the queue. (Test.)
6. The frontend type-checks and builds, and `/embed/ghl?locationId=x` returns 404. (Manual.)
7. Unchanged: the existing `ghlWebhook.test.ts` passes without edits; `GET /api/ghl-oauth/callback` with no `code` returns 400;
   `GET /api/ghl/connection` with no login returns 401; `POST /internal/ghl/push/call-log` and `/push/booking` with empty bodies return 400. (Test.)
8. The change adds no migration or data script and does not touch `shared/src/prisma/` or any `.env*` file. (Diff check.)
9. `npm run build --workspaces --if-present` and `npm run test:all` pass.

**Out of scope.** The rebuild below; changes to the webhook route or OAuth (CAL-028); error handling across services (CAL-067); changing or
deleting existing data; `.env*` and `Caddyfile` edits.

**Compliance and security.** Closing these removes an unauthenticated read of tenant data, a cross-tenant write and an unauthenticated way to
queue calls. No compliance check, quota or spend cap is changed. Customers lose no working call feature. They lose the embedded activity page,
and the workflow action's contact import (contact sync by webhook is unchanged). The product is not live.

## Rebuild later

A separate backlog item. Vendor facts are from HighLevel's documentation as read on 2026-12-25 by the researcher; none has been tested.
Both features need testing with a real HighLevel account.

**Workflow action**
- Customers switch to HighLevel's Custom Webhook action, which can send a secret header. HighLevel charges about $0.01 per run after 100 free.
- A random token per GHL connection: shown once, stored as a hash, rotatable, removed on disconnect.
- The organisation comes from the token, never the body. Body `locationId` must match the connection.
- `customData.campaignId` must belong to that organisation (not checked in the removed code, which let a lead be written into another tenant's
  campaign).
- One call per contact and campaign per day, to limit replays, and a rate cap.
- Quota, spend cap, DNC, consent and call-window checks confirmed on this path before dialling.
- A new way to queue the call, with a job id BullMQ accepts. Report failure to the caller; the old code answered 202 either way.
- Set `CAMPAIGN_SERVICE_URL` in `docker-compose.compact.yml`, where it is missing.

**Embedded page**
- Use a marketplace Custom Page and decrypt HighLevel's encrypted user context on the server.
- Require exactly one active connection for `activeLocation`.
- Confirm the user through the GHL users API: the blob is encrypted but apparently not authenticated, and has no documented expiry.
- Accept each blob once, then issue a short session.
- Set `frame-ancestors`.

## Technical plan

Deletion only, exactly the "Dead, remove" table; nothing replaces it, so unknown paths fall through to Express's 404. One change across crm-service,
campaign-service, api-gateway, `bundles/edge` and the frontend, made by the main session as an exception to one service per task because it adds
no code. References were searched first: no other caller. `/api/ghl` does not match `/api/ghl-embed` or `/api/ghl-workflow`, because Express
matches mounts on path boundaries. No schema, `shared/` or dependency change. Rollback: revert the commit, which reopens both holes.
qa covers criteria 1, 2, 5 and 7. Merge order with CAL-067: either; whichever is second resolves the `app.ts` and `index.ts` lines.

## Log
- 2026-12-25 product-owner: spec written
- 2026-12-25 main session: technical plan and removal (d5c2760); full build and existing tests pass
- 2026-12-25 qa: 20 tests for criteria 1, 2, 5, 7 and the proxy guard; 12 fail on the old code; criterion 6 checked; 1323 tests pass (a71f9cc)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-068-security.md); criterion 4 met on the real bundles and gateway; six older findings to be filed
