# Callora backlog

Owned by the product-owner agent. Rules: max 5 items in **Ready**; finished items move to **Done** with their PR number; features stay in **Parking lot** until
launch (see `docs/factory/WORKFLOW.md`). Score = impact × confidence ÷ effort (1–5 each).

## Now

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-032 | CAL-027 F3 (score 5×5÷2 = 12.5, High, unblocks CAL-030): scope inbound reply matching to a tenant. `notification-service/src/routes/coldEmailInbound.ts:178-184` matches `ColdRecipient` by `fromEmail` across all orgs, so a prospect in two tenants' sequences has the reply attached to the most recently updated org. Resolve the org from the `to` mailbox (`ColdEmailSender`) first. Needs spec | security | backend-dev | In progress (worktree, branch cal-032-inbound-tenant-scope) |
| CAL-039 | CAL-027 F10 (score 3×5÷2 = 7.5, Medium, unblocks CAL-030): cold-send branch in `resendWebhook.ts` commits `coldSend.bouncedAt`/`complainedAt` before the sequence, recipient and domain writes, so a retry after a failure skips them. Put the writes in one transaction. Needs spec | bug | backend-dev | In progress (worktree, branch cal-039-cold-send-retry) |

## Ready

| ID | Title | Type | Score | Owner | Needs approval |
|---|---|---|---|---|---|
| CAL-002 | DB-backed tenant-isolation test harness + tests for crm-service routes | tech-debt | 5×5÷3 = 8.3 | qa | no |
| CAL-004 | Security audit of `$queryRawUnsafe` uses (~8 files in campaign, calling, platform) | security | 5×4÷2 = 10 | security-reviewer | no |
| CAL-028 | GHL webhooks: verify `X-GHL-Signature` (Ed25519, GHL public key) instead of a shared-secret HMAC — inbound GHL sync can't work today | bug | 4×5÷2 = 10 | backend-dev | no |

## Next

| ID | Title | Type | Owner |
|---|---|---|---|
| CAL-038 | CAL-027 F9 (score 4×4÷3 = 5.3, High, unblocks CAL-030 and CAL-037; needs-approval: yes): org attribution for outbound suppressions. Cold-send workers write no `EmailLog`, so `notification-service/src/routes/resendWebhook.ts` scopes a cold-send bounce globally or to whichever org last logged the address. Derive the org from `ColdSend`/`EmailSend` by `providerMessageId`. Needs spec | compliance | backend-dev + human |
| CAL-033 | CAL-027 F4 (score 4×3÷1 = 12, Medium, unblocks CAL-030): apply the approved suppression policy (D-005) in `notification-service/src/routes/resendWebhook.ts:90`: suppress only `email.bounced` with `data.bounce.type` "Permanent", and `email.complained`. `email.delivery_delayed` and Transient/Temporary/Undetermined bounces must not suppress. The spec must say how the cold-send branch (stop recipient, bounce counter, domain penalty) treats non-permanent bounces. Needs spec | compliance | backend-dev |
| CAL-030 | CAL-027 F1 (score 5×5÷2 = 12.5, High; BLOCKED by CAL-032, CAL-038, CAL-039 and CAL-033): raw-body routing for Resend webhooks in the compact bundles. `bundles/io/src/index.ts:59` runs `express.json()` before the notification app (`:69`), so both routes return 400; call `mountResendWebhooks(app)` next to `mountStripeWebhook`. `bundles/edge/src/index.ts:214` mounts auth's global `express.json()` first and has no `/api/cold-email/inbound` route; add raw proxies for `/api/email/webhook/resend` and `/api/cold-email/inbound/resend` before `:214`, off `authLimiter` (mirror `services/api-gateway/src/index.ts:148-164`). Add runbook note on `whsec_` secrets. Production Resend delivery stays broken until this ships. Needs spec | ops | devops |
| CAL-036 | CAL-027 F7 (score 3×4÷2 = 6, High per plan, Low per review; unblocks CAL-031): quota and spend-cap check before Gemini in `notification-service/src/lib/coldEmailAi.ts`; `classifyReply` and `generateOpener` call `meterAndCharge` only after the call. Needs spec | security | backend-dev |
| CAL-037 | CAL-027 F8 (score 4×4÷2 = 8, High; BLOCKED by CAL-038): BullMQ job ids containing `:` are rejected, so `lib/webhookEmit.ts:47` (`delivery:<id>`) and `routes/emailMarketing.ts:261,297,1047` never queue; tenant email webhooks are lost and campaign dispatch is affected. Needs spec | bug | backend-dev |
| CAL-034 | CAL-027 F5 (score 3×4÷1 = 12, Medium): `notification-service/src/routes/emailCompliance.ts:41` upserts suppression with a null org, so one-click unsubscribe without `orgId` fails Prisma validation; switch to `upsertSuppression`. Needs spec | bug | backend-dev |
| CAL-035 | CAL-027 F6 (score 2×4÷1 = 8, Medium): `notification-service/src/lib/email.ts:64` `isSuppressed(email, null)` passes `organizationId: undefined`, which drops the filter and matches any org's suppression (over-suppression, not a leak). Needs spec | bug | backend-dev |
| CAL-020 | Password-reset hardening: hash stored tokens, invalidate a user's other tokens on reset, atomic single-use (flip the 2 `it.fails` tests) | security | backend-dev |
| CAL-017 | Schema/migration drift: add migration for `Contact @@unique([organizationId, ghlContactId])` (DB allows duplicate GHL contacts per org) + index-name drift; then make the CI drift check blocking | bug | db-migration |
| CAL-007 | Shared LLM provider in `@callora/shared` (Gemini prod / Ollama dev / fake for tests) + labelled qualification eval set | tech-debt | architect → backend-dev |
| CAL-023 | Tenant frontend: on 401 from the API (revoked/expired session), sign out and send the user to /login instead of showing an error (`frontend/src/lib/api.ts`); avoid a redirect loop with the logged-in check on /login | bug | frontend-dev |
| CAL-008 | Frontend ESLint cleanup (~220 errors), then make lint blocking in CI | tech-debt | frontend-dev |
| CAL-009 | Docs cleanup: remove refs to missing docs (SECRETS.md, COMPACT_DEPLOY.md, INCIDENT_PLAYBOOK.md, MICROSERVICES_PLAN.md, AGENT.md) and old "EzLeadsAI" naming | tech-debt | devops |
| CAL-010 | Staging environment: Stripe test mode, Vapi test numbers, sandbox email | ops | devops |
| CAL-011 | Architecture + launch-gap audit against `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md` | audit | architect |
| CAL-012 | Unit tests for notification, crm, analytics services and `shared` (quota, secrets) | tech-debt | qa |
| CAL-013 | 2FA for tenant and platform users | security | architect → backend-dev |
| CAL-015 | Tests for TCPA call-window logic (`campaign-service/src/lib/callWindow.ts`) — currently untested and clock-dependent | compliance | qa |
| CAL-016 | Port `calling-service/src/compliance/__tests__/compliance.test.ts` (jest globals, `@ts-nocheck`) to vitest — it's excluded from runs today | compliance | qa |
| CAL-022 | Stop returning internal `error.message` on 500s (auth-service register/login, then other services) | security | backend-dev |
| CAL-024 | Dev `docker-compose.yml`: notification-service Dockerfile builds from its own folder and can't install `@callora/shared`; switch to the multi-stage shared-builder pattern the other services use | bug | devops |
| CAL-025 | Pass `COLD_EMAIL_TRACK_SECRET` into the io bundle in production compose (docs tell operators to set it; today it's ignored and tracking uses NEXTAUTH_SECRET) | ops | devops |
| CAL-026 | Stripe webhook idempotency (use the unused `StripeWebhookEvent` table) + ignore out-of-order subscription events | bug | backend-dev |
| CAL-029 | Document the required Vapi server credential (HMAC, `x-vapi-signature`, hex, body) in the runbook; consider a signed timestamp + replay window | ops | devops |
| CAL-014 | Review `.gitignore`: blanket `*md`, `*.env.example`, `*.gitignore` rules hide new docs and env templates (factory paths already exempted) | tech-debt | devops |

## Parking lot

_Feature proposals accepted for after launch go here._

| ID | Title | Type | Owner |
|---|---|---|---|
| CAL-031 | CAL-027 F2 (score 3×4÷3 = 4, Medium; BLOCKED by CAL-036): fetch inbound email content. `email.received` carries no html, text or headers; fetch by `email_id` from the Resend receiving API so `In-Reply-To` threading and Gemini classification have input (today: sender-address matching and empty `bodyText`). Parked until after launch by the human (2026-11-28); still blocked by CAL-036 | bug | backend-dev |

## Done

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-001 | Software factory phase 1 (CLAUDE.md, agents, CI, deploy guard) | tech-debt | devops | PR #1, merged 2026-11-28 |
| CAL-005 | `npm ci` reproducible: synced root `package-lock.json` | tech-debt | devops | PR #1, merged 2026-11-28 |
| CAL-018 | Local factory board app (`npm run board`) | tooling | devops | PR #2, merged 2026-11-28 |
| CAL-003 | auth-service tests: login, revocation, password reset, roles (44 tests) | tech-debt | qa | PR #3, merged 2026-11-28 |
| CAL-021 | Role changes revoke existing sessions | security | backend-dev | PR #4, merged 2026-11-28 |
| CAL-019 | Remove hard-coded JWT / OAuth-state / tracking fallback secrets; fail closed; boot checks; fix cold-email unsubscribe signing | security | backend-dev | PR #5, merged 2026-11-28 |
| CAL-006 | Webhook tests: signature + idempotency for Stripe, Vapi, Resend, GHL | tech-debt | qa | PR #6, merged 2026-11-28 |
| CAL-027 | Resend webhooks: Svix verification, `svix-id` idempotency, global suppression fix. Production delivery blocked until CAL-030 | compliance | backend-dev | PR #7, merged 2026-11-28 |
