# Callora backlog

Owned by the product-owner agent. Rules: max 5 items in **Ready**; finished items move to **Done** with their PR number; features stay in **Parking lot** until
launch (see `docs/factory/WORKFLOW.md`). Score = impact × confidence ÷ effort (1–5 each).

## Now

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-019 | Remove hard-coded JWT / OAuth-state / tracking fallback secrets; fail closed; boot checks; fix cold-email unsubscribe signing | security | backend-dev | PR open |

## Ready

| ID | Title | Type | Score | Owner | Needs approval |
|---|---|---|---|---|---|
| CAL-002 | DB-backed tenant-isolation test harness + tests for crm-service routes | tech-debt | 5×5÷3 = 8.3 | qa | no |
| CAL-004 | Security audit of `$queryRawUnsafe` uses (~8 files in campaign, calling, platform) | security | 5×4÷2 = 10 | security-reviewer | no |
| CAL-006 | Webhook tests: signature + idempotency for Stripe, Vapi, Resend, GHL | tech-debt | 5×4÷3 = 6.7 | qa | no |
| CAL-027 | Resend webhooks: implement Svix verification (`svix-id/timestamp/signature`, `whsec_` key, 5-min window) in resendWebhook + coldEmailInbound — real deliveries are rejected today, so bounces/complaints are never suppressed | compliance | 5×5÷2 = 12.5 | backend-dev | no |
| CAL-028 | GHL webhooks: verify `X-GHL-Signature` (Ed25519, GHL public key) instead of a shared-secret HMAC — inbound GHL sync can't work today | bug | 4×5÷2 = 10 | backend-dev | no |

## Next

| ID | Title | Type | Owner |
|---|---|---|---|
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

## Done

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-001 | Software factory phase 1 (CLAUDE.md, agents, CI, deploy guard) | tech-debt | devops | PR #1, merged 2026-11-28 |
| CAL-005 | `npm ci` reproducible: synced root `package-lock.json` | tech-debt | devops | PR #1, merged 2026-11-28 |
| CAL-018 | Local factory board app (`npm run board`) | tooling | devops | PR #2, merged 2026-11-28 |
| CAL-003 | auth-service tests: login, revocation, password reset, roles (44 tests) | tech-debt | qa | PR #3, merged 2026-11-28 |
| CAL-021 | Role changes revoke existing sessions | security | backend-dev | PR #4, merged 2026-11-28 |
