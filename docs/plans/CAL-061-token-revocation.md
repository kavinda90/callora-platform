# CAL-061 — Revoked logins stop working in every service

needs-approval: yes (changes authentication on every tenant route; Kavinda asked for this item to be started 2026-12-25) · type: security · owner: architect, then backend-dev · services: analytics, billing, calling, campaign, crm, lead, notification, auth (`shared/` if the architect puts the check there)

## Spec

**Problem.** Revoking a login works only in auth-service.
- Three writes bump `User.tokenVersion`: password reset (`services/auth-service/src/routes/auth.ts:357`), role change
  (`services/campaign-service/src/routes/settings.ts:205`) and GDPR org delete (`services/crm-service/src/routes/privacy.ts:296`).
- Auth-service compares it, in `middleware/requireAuth.ts:48-61` and in the `/api/me` check (`routes/me.ts:48-81`).
- The other seven services verify the signature and the org's status, then trust `organizationId` and `role` from the token
  (`services/*/src/middleware/requireAuth.ts:41-50`). The gateway only verifies the signature
  (`services/api-gateway/src/middleware/tenantAuth.ts:39`).
- So a stolen token survives a password reset, and a demoted admin keeps admin rights outside auth-service, until the token expires (7 days,
  `shared/src/auth/index.ts:64`). CAL-021's plan says every service already compares the version. It does not.

**User story.** As a tenant admin, when I change someone's role or a password is reset, the old sessions stop working everywhere at once.

**The copies.** The seven non-auth files are the same code; only calling and lead add a default export. The differences that matter are
between them and auth-service:

| | auth-service `requireAuth` | the other seven |
|---|---|---|
| User exists, `tokenVersion` matches | checked | **not checked** |
| Email verified | required (except `requireAuthAllowUnverified`) | not checked |
| `PAST_DUE` org | allowed | 402 |
| 402 body | one message | message plus `status` |

Neither compares the token's `organizationId` or `role` with the user row. Both turn any database error into 401 "Invalid token".

**Entry points in scope**
- The seven service middlewares, and so every router that uses them, including `/api/v1` when called with a JWT
  (`services/lead-service/src/routes/publicV1.ts:23`).
- Auth-service `requireAuth`, `requireAuthAllowUnverified` and the `/api/me` check, which gain the organisation and role rules.
- The same code as run by the `edge`, `core` and `io` bundles.
- I found no other place that accepts a tenant login token: no other `jwt.verify` of one, no optional auth, no websocket and no SSE route. The
  frontend opens an `EventSource` on `/api/campaigns/:id/progress/stream?token=` (`frontend/src/hooks/useCampaignProgress.ts:47`), but no
  service implements that route. If it is ever built, this rule applies to it.

**A gateway-only check is not enough, and none is required.** The edge bundle proxies `/api/v1` and `/api/webhooks` without `tenantAuth`
(`bundles/edge/src/index.ts:309`, `:334`) and runs `/api/auth` and `/api/me` in process. `docker-compose.yml` publishes every service port.
Production publishes only edge (`docker-compose.compact.yml:73`), but anything on the internal network can reach `core` and `io`. Each
service must check for itself. The gateway may stay signature-only.

**The rule.** A tenant token is accepted only if all of these hold, read from the database:

| Case | Result |
|---|---|
| No user with the token's `userId`, or no `userId` | 401 |
| `tokenVersion` claim missing or not a number | 401 |
| `tokenVersion` differs from the user's | 401 |
| Token `organizationId` differs from the user's (moved user, forged pair) | 401 |
| Token `role` differs from the user's | 401 |
| All match | existing org-status rules apply, unchanged |
| The lookup itself fails | 503, request not handled |

- **Missing claim.** Auth-service treats it as 0 today. Both places that mint login tokens include it (`shared/src/auth/index.ts:60`,
  `services/platform-service/src/routes/impersonate.ts:73`) and the product is not live, so reject it.
- **Role or org mismatch** is rejected, not silently corrected: same "sign in again" result as CAL-021. It also covers a direct database edit
  that did not bump the version.
- **Speed.** Immediate. The first request checked after the revoking write commits is rejected. No cache. A request already past the check may
  finish. The cost is one primary-key read per request, which auth-service already pays.
- **Lookup failure** never lets the request through. It is 503, not 401, so that a database blip does not look like a revocation (and, once
  CAL-023 lands, sign everyone out).

**Impersonation tokens** carry `userId`, `organizationId`, `email`, `role`, `tokenVersion` and `impersonatedBy`, live 15 minutes and are signed
with the tenant secret (`impersonate.ts:67-78`). They copy the target's current values, so the rule does not break them. They get no
exemption: if the impersonated user is reset, demoted or deleted, the token dies too, and the operator issues a new one.

**Acceptance criteria**

Checked by tests in each affected service's `__tests__/`, through the real router or middleware, with Prisma mocked. "Each service" means
auth, analytics, billing, calling, campaign, crm, lead and notification.

1. In each service, a token whose `tokenVersion` is older than the user's gets 401, and the route handler does not run (no write, no queue
   job, no vendor call, no metering).
2. In each service, a token with a matching version, org and role gets the same response as today.
3. In each service, each of these gets 401: unknown `userId`; no `userId`; missing `tokenVersion`; non-numeric `tokenVersion`; a
   `organizationId` that is not the user's; a `role` that is not the user's.
4. In each service, when the user lookup throws, the response is 503 with a generic message, the handler does not run and no Prisma error text
   is returned.
5. No caching: with one app instance, a request succeeds, the stored `tokenVersion` is bumped, and the very next request with the same token
   gets 401.
6. A role change through `PATCH /api/settings/team/:userId/role` makes the target's old token fail on a route in a different service (tenant
   test, or manual step on a running stack). Steps: sign in as two users; demote one; with the old token call `GET /api/contacts` and
   `GET /api/compliance/suppressions`; both return 401; sign in again and both work with the new role.
7. An impersonation token issued by the current `impersonate.ts` shape is accepted by a non-auth service, and rejected after the target
   user's `tokenVersion` is bumped.
8. `/api/v1` with a `cal_` API key behaves as today: no user lookup is added to that path, and it still works when the key's creator has been
   demoted or no longer exists. `/api/v1` with a JWT follows criteria 1 to 4, and a rejected JWT is not metered.
9. `/api/me/*` still admits `PAST_DUE` and `SUSPENDED` orgs with a valid token, and rejects the cases in criterion 3.
10. The 402 rules of each service and auth-service's email-verified rule are unchanged.
11. A test fails if any of the eight services accepts a stale-version token, so that a new or copied middleware cannot quietly drop the check.
    One shared implementation is preferred; the architect decides.
12. Typecheck passes and `npm run test:all` passes. Existing test fixtures that sign tokens without `tokenVersion`, or with a role or org that
    does not match the seeded user, are corrected rather than the rule loosened.

**Behaviour changes to expect**
- Each tenant request in seven services costs one more database read.
- After a role change, password reset or GDPR delete, the user gets 401 everywhere. The tenant app shows API errors instead of the login page
  until CAL-023 lands; its session still looks signed in. The user can sign out from the sidebar and sign in again. CAL-023 should treat this
  401 as "session ended" and should not sign out on 503.
- A database outage now reads as 503 rather than 401 "Invalid token".

**Out of scope**
- CAL-023 (frontend handling of 401).
- Requiring a verified email outside auth-service. The gap is small: login refuses unverified users (`auth.ts:173`), so the practical case is an
  impersonation token for an unverified user, which works in the other services and not in auth-service.
- A new revocation trigger (logout everywhere, removing a team member, revoking impersonation tokens one by one).
- Org-status rules and their differences, including `PAST_DUE` handling in billing-service.
- Public API keys (`cal_*`), the Zapier trigger token (`services/crm-service/src/routes/webhooks.ts:102-153`), webhook signatures, OAuth state,
  unsubscribe and tracking links, the cold-email admin token and platform JWTs. None of these is a tenant login, and `tokenVersion` does not
  revoke them.
- Token lifetime, refresh tokens, 2FA.

**Compliance / security notes**
- CLAUDE.md rule 1: the org used for scoping must now match the user row, not only the signature.
- CLAUDE.md rule 8: nothing here loosens auth. Missing data, mismatches and errors all reject.
- Unsubscribe tokens are signed with the same `NEXTAUTH_SECRET` (`services/notification-service/src/lib/coldEmailRender.ts:69-86`). The services
  must keep rejecting them; they have no `userId` (criterion 3).
- Required before go-live.
- Follow-up to file: API keys and the Zapier token created or seen by a demoted or removed admin stay valid until rotated by hand.

## Technical plan

## Log
- 2026-12-25 product-owner: spec
