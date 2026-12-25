# CAL-061 — Revoked logins stop working in every service

needs-approval: yes (changes authentication on every tenant route; Kavinda asked for this item to be started 2026-12-25) · type: security · owner: architect, then backend-dev · services: analytics, billing, calling, campaign, crm, lead, notification, auth, `shared/`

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
9. `/api/me/*` still admits `PAST_DUE`, `SUSPENDED` and `CANCELED` orgs with a valid token (today's code checks no status, despite its comment), and rejects the cases in criterion 3.
10. The 402 rules of each service and auth-service's email-verified rule are unchanged.
11. A test fails if any of the eight services accepts a stale-version token, so that a new or copied middleware cannot quietly drop the check.
    One shared implementation is preferred; the architect decides.
12. Typecheck passes and `npm run test:all` passes. Existing test fixtures that sign tokens without `tokenVersion`, or with a role or org that
    does not match the seeded user, are corrected rather than the rule loosened.

**Behaviour changes to expect**
- Each tenant request in seven services costs one more database read.
- After a role change, password reset or GDPR delete, the user gets 401 everywhere. The tenant app does not show the login page until
  CAL-023 lands; its session still looks signed in. In-app navigation shows API errors. A full page load goes to the **onboarding wizard**, because
  a failed `/settings` call is swallowed and reads as "onboarding not complete" (`frontend/src/app/actions/onboarding.ts:44`,
  `frontend/src/app/(dashboard)/layout.tsx:40`). A 503 does the same. The user can sign out from the sidebar or the wizard and sign in again.
  CAL-023 should treat this 401 as "session ended", should not sign out on 503, and should stop that redirect.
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

### Approach
Put the identity check in one function in `shared/src/auth/index.ts`, next to the token signer. It takes a Prisma client and the
`Authorization` header, and returns either the user or a status and message. It knows nothing about Express. Each `requireAuth.ts` keeps
its exports, types, 402 rules and bodies, and calls it instead of `jwt.verify`. The `/api/me` check moves into auth-service's
`requireAuth.ts`, so no route file verifies tokens. A root test finds every service's middleware and runs the rejection cases against it.

**Sign-off (CLAUDE.md §6): I approve this change to `shared/src/auth/index.ts`, and no other file in `shared/src`.** It affects every service
and bundle image, so all are rebuilt. `shared/src/index.ts` already re-exports the file (`:2`).

### Decisions
- **Shared core, not eight copies and not a shared middleware.** Eight copies are how seven of them lost the check. A shared middleware would
  need options for the 402, email and `/api/me` differences, and `shared` does not declare Express. `jsonwebtoken` and its types are there.
- **The Prisma client is an argument, with a type-only import.** The file then still loads without a generated client, as
  `services/auth-service/src/__tests__/helpers/setup.ts:19` needs. Each service passes the `prisma` it already imports, so test fakes work.
- **A mocked package can't become permissive.** The wrapper goes on only when the result says `ok: true`. If a test mocks `@callora/shared` without
  the function, Vitest throws; an automock returns `undefined`, which throws too. Either way `next()` is not called. The common stub
  (`tests/_stubs/callora-shared.ts`) re-exports the real function, never a fake that says yes.
- **One Prisma call, one pool checkout.** User and org status come from one `user.findUnique` with a nested `organization` select. Prisma sends
  that as two primary-key SELECTs.

  | | Prisma calls today | After | SELECTs today | After |
  |---|---|---|---|---|
  | Seven services | 1 | 1 | 1 | 2 |
  | Auth-service, `/api/me` | 2 | 1 | 2 | 2 |

  Two separate calls would take two connections on every request, in bundles that have no `connection_limit` (CAL-047). The extra SELECT holds
  the connection slightly longer, and no transaction is open. CAL-047 is not a prerequisite.
- **Status split.** Only two things are inside a `try`, each its own:

  | Step | Failure | Result |
  |---|---|---|
  | No `Bearer` header | | 401, today's message |
  | Read `NEXTAUTH_SECRET` | missing | 500, today's message, checked before verifying (CAL-019) |
  | `verifyTenantToken` | any throw | 401 `Unauthorized: Invalid token` |
  | `userId`, `organizationId`, `role` are non-empty strings and `tokenVersion` is a number | not so | 401 `Unauthorized: Token revoked`, **no query** |
  | `findUnique` | any throw, including a pool timeout | 503 `Service temporarily unavailable` |
  | Row exists; version, org and role are strictly equal | not so | 401 `Unauthorized: Token revoked` |

  The claim check comes before the query because Prisma throws on an undefined id, which would turn a bad token into a 503. A 503 logs the error's
  `name` and `code`, never its message. `next()` is called outside any `try`, so a handler's error is never reported as an auth failure.
- **`req.user` is set only on success** and still holds the whole decoded payload, including `impersonatedBy`.
- **Changed 401 texts.** Auth-service's `user not found` and `/api/me`'s `Unauthorized` become `Unauthorized: Token revoked`, as does an org that no longer
  exists. The frontend matches on none of them.

**Who could be locked out: nobody with a current token.** Checked each place:

| Flow | Finding |
|---|---|
| Login (`routes/auth.ts:180`) | Signs version, org and role from the row it just read. If a reset lands during the password check, the new token is already stale. Correct |
| Impersonation (`impersonate.ts:67`) | Reads the user by `organizationId: orgId`, so the org claim equals the row. Selects role and version |
| Register, verify email, resend, reset | Mint nothing. Verifying an email bumps nothing, and login follows it |
| Invitation, 2FA login, SSO exchange | Not in the backend. The frontend calls `/auth/2fa/login` and `/auth/sso/exchange` (`frontend/src/lib/auth.ts:55`, `:145`), and no service has them. They must use `signTenantAccessToken` if built |
| Frontend session | Stores the token unchanged, never signs one. Its own copy of `role` is for display |
| Role casing | A Postgres enum (`ADMIN`, `MEMBER`, `VIEWER`) copied as is. The role route accepts only those three. Role `API` comes only from API keys, which skip this check |
| Writes to the user row | Only role change touches `role`, and it bumps the version. Nothing changes `organizationId` |

**Load.** A full dashboard load makes five API calls from the layout plus the page's own. Two of the five (`/settings`, `/billing/credits`) gain a SELECT;
the other three go to auth-service. A running campaign page reloads all that every 8 s and polls progress every 10 s: about 4 extra
SELECTs per 8 s for each open tab. The 3 s onboarding poll uses `/api/me` and makes fewer Prisma calls than today. `/api/leads/:id` intel routes run
the check twice, since two routers share the prefix, as today. No cache is needed.

**Contract**
```ts
// shared/src/auth/index.ts
import type { PrismaClient } from "../prisma/generated/index.js"; // type only: must be erased

export type TenantSession =
  | { ok: true; user: TenantTokenPayload & { email: string }; emailVerified: boolean; orgStatus: string }
  | { ok: false; status: 401 | 500 | 503; error: string };

/** Never throws. The only way a service may accept a tenant login token. */
export async function checkTenantSession(
  db: Pick<PrismaClient, "user">,
  authorization: string | undefined
): Promise<TenantSession>;
```
`email` is `claims.email ?? ""`. The signature compiles against the generated client, so `shared`'s build checks the select.

### Changes by owner
**One backend-dev does all of it, in one PR.** This is an exception to one service per task: it is the same edit in each service, and a split
would leave services disagreeing about which tokens are valid. The worktree has no `node_modules`: run `npm ci`,
`npm run prisma:generate -w @callora/shared` and `npm run build -w @callora/shared` first. Don't commit `shared/src/prisma/generated/**`.

**backend-dev** (only these files, in this order; no tests)
- [ ] `shared/src/auth/index.ts`: the contract above. Rebuild `shared`.
- [ ] `services/auth-service/src/middleware/requireAuth.ts`: `requireAuth` and `requireAuthAllowUnverified` keep their order (session, 403 unverified,
  402). Add `requireAuthAnyOrgStatus`: the session check only.
- [ ] `services/auth-service/src/routes/me.ts`: use it in place of `permissiveAuth`; delete that, `tenantSecret` and the `jwt` import. Correct
  the comments, which say `CANCELED` orgs are refused and `PAST_DUE` ones blocked by `requireAuth`.
- [ ] `services/auth-service/src/routes/auth.ts`: remove the dead `jwt` import (`:3`) and `void jwt` (`:410`). Nothing else.
- [ ] `services/{analytics,billing,calling,campaign,crm,lead,notification}-service/src/middleware/requireAuth.ts`: `authenticate` calls the core, then
  today's two 402 branches from `orgStatus`. Keep `requireRole`, `AuthRequest` and the default exports in calling and lead.
- [ ] `services/analytics-service/package.json`: add `"test": "vitest run"`. No new dependency.
- [ ] `npm run build --workspaces --if-present`.

Leave alone: the gateway, `impersonate.ts`, `apiKeyAuth.ts`, and each service's `jsonwebtoken` dependency (tests sign with it).

**qa** (`**/__tests__/**`, `tests/**`, vitest configs)
- [ ] `tests/_stubs/callora-shared.ts`: re-export the real `checkTenantSession`.
- [ ] `vitest.root.config.ts`: alias `@callora/shared` to that stub, as the services do.
- [ ] `services/analytics-service/vitest.config.ts` (new): copy crm-service's.
- [ ] auth-service helpers: `setup.ts` exposes the real `checkTenantSession`; `fakeDb.ts` resolves the nested `organization` select; `fixtures.ts`
  lets `tokenFor` override or omit each claim; `http.ts` mounts `/api/me`. No existing fixture breaks the new rule.
- [ ] The tests below.

**security-reviewer**: `docs/reviews/CAL-061-security.md`. Focus on the status split, the allow-list in test 1, and `/api/v1`. On a running stack,
turn on Prisma query logging to confirm two SELECTs per check, and stop Postgres to confirm the 503.

### Schema
None. No migration.

### Cross-cutting checks
- **Tenant scoping (rule 1):** strengthened. The org used for every query now matches the user's row.
- **Secrets (rule 2):** `NEXTAUTH_SECRET` is a bootstrap secret, still read from the environment at request time. No vendor key involved.
- **Two auth planes (rule 3):** unchanged. `verifyPlatformToken` is not touched.
- **Quota and spend cap (rule 4):** `/api/v1` meters after the check, so a refused token is not metered.
- **DNC/consent, webhook signatures:** not applicable. Webhook and internal routes don't use this middleware.
- **Audit log:** no new entries. A 401 is not a mutation.

### Tests required (qa)
Numbers in brackets are the acceptance criteria.
1. **[11] `tests/tenant-auth-guard.test.ts` (new, root), source scan**, in the style of `tests/no-secret-fallbacks.test.ts`. It lists `services/*` from disk,
   so a new service is included. Skip tests and `dist`.
   - Every service except api-gateway and platform-service has `src/middleware/requireAuth.ts`.
   - In `services/*/src` and `bundles/*/src`, only allow-listed files import `jsonwebtoken` or `jose`, or name `verifyTenantToken`. Each entry has a
     reason: gateway `tenantAuth.ts` (signature only), platform `platformAuth.ts` and `impersonate.ts`, notification `coldEmailRender.ts` and
     `emailCompliance.ts` (unsubscribe links).
   - Only `requireAuth.ts` files and an allow-list read the `authorization` header: gateway `tenantAuth.ts`, lead `apiKeyAuth.ts`, notification
     `platformAdmin.ts`, platform `platformAuth.ts`.
   - An allow-list entry whose file is gone fails. Prove that the scan works on an in-memory sample that calls `jwt.verify`.
2. **[1-5, 7, 11] Same file, behaviour.** Import each `requireAuth.ts` found above and run every exported function with three parameters
   (`requireRole` takes a rest parameter, so its length is 0). Fail if a file yields none. Use a fake `prisma` with one stored user, and the real core.
   - Valid token: `next()` called once, `req.user` has the claims. Without this control the refusals prove nothing.
   - Each criterion 3 case, an older and a newer version, wrong signature, expired, an unsubscribe-shaped token: 401, no `next()`, no `req.user`.
     Claim-shape cases also make no query.
   - A lookup that rejects with `P2024` and a marker in its message: 503, no `next()`, marker in neither the body nor the logs.
   - Accept, bump the stored version, same token: 401. Same for an impersonation-shaped token.
   - No `NEXTAUTH_SECRET`: 500.
3. **[1, 2, 4, 10] `tokenRevocation.test.ts` in each of the eight services**, through one real router with only Prisma, queues and vendors mocked:
   - Current token: normal response. Stale token and failed lookup: 401 and 503, with no other Prisma call, queue job, vendor call or metering.
   - 402 and its exact body for `SUSPENDED`, `CANCELED` and `PAST_DUE`. In auth-service `PAST_DUE` passes and unverified is 403.
   - **Cross-tenant negative:** org A's user with a token naming org B gets 401, and no query uses org B.
4. **[8] lead-service, `/api/v1`:** a `cal_` key works with `user.findUnique` never called and its creator demoted or missing. A refused JWT never
   reaches `meterAndCharge`; a valid one is metered once.
5. **[9] auth-service, `/api/me/status`:** `PAST_DUE`, `SUSPENDED` and `CANCELED` give 200; each criterion 3 case gives 401; a failed lookup 503.
6. **[6]** Manual, with the steps in the criterion. Automated cover is `settings-role-change.test.ts` (the bump) plus test 2 (every service obeys it).
7. **[12]** Full build, and `npm run test:all` listing analytics-service.

What test 1 can't catch: a route mounted with no middleware at all, or code that hides a JWT library behind a wrapper. Both stay with review.

### Parallel work: CAL-062
It changes `shared/src/secrets/**`, `schema.prisma` and probably `shared/src/index.ts`, plus each service's secret wrapper.
- **No source file should be touched by both.** This item must not edit `shared/src/index.ts`, the schema or the generated client.
- **Possible overlap: `tests/_stubs/callora-shared.ts`** (and `vitest.root.config.ts` if CAL-062 adds a root test). Here it is one added export line at the end of the
  stub and one alias. Whichever merges second keeps both sides, then rebuilds `shared` and runs `npm run test:all`.

### Risks & rollback
- **Every tenant route depends on one function.** A mistake locks everyone out or lets stale tokens in. Tests 2 and 3 cover both directions.
- **A revoked user lands in the onboarding wizard on a full page load**, not on the login page (see Behaviour changes). Do CAL-023 next, and before go-live.
- **Database slowness shows as 503** after Prisma's pool timeout, where it was a misleading 401.
- **Deploy** needs all three bundles, in any order: tokens don't change, so nobody is signed out unless already revoked. Until the last bundle is
  up, its services keep today's behaviour.
- **Rollback:** revert the PR and redeploy. No data or token format changes. It reopens the hole, so revoked tokens work again until they expire.

### Order
1. backend-dev, all steps. qa can write tests 1 and 2 against the contract at the same time.
2. qa: stub, configs, helpers, tests 3 to 5. auth-service's existing tests fail between steps 1 and 2; that is expected.
3. security-reviewer, then the manual check for criterion 6.

## Log
- 2026-12-25 product-owner: spec
- 2026-12-25 architect: technical plan
- 2026-12-25 backend-dev: shared session check wired into the eight tenant services and /api/me; analytics test script; no tests (qa) (2adcf94)
- 2026-12-25 qa: tenant-auth guard (source scan and behaviour matrix), router-level revocation tests in the eight services, /api/v1 and /api/me cases; 75/75 mutations killed; criterion 6 manual check still to do (092b571)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-061-security.md); criterion 6 passed at API level through the edge bundle; older findings to be filed as backlog items
