# Callora backlog

Owned by the product-owner agent. Rules: max 5 items in **Ready**; finished items move to **Done** with their PR number; features stay in **Parking lot** until
launch (see `docs/factory/WORKFLOW.md`). Score = impact × confidence ÷ effort (1–5 each).

## Now

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-018 | Local factory board app (`npm run board`) to visualise backlog + pipeline | tooling | devops | |

## Ready

| ID | Title | Type | Score | Owner | Needs approval |
|---|---|---|---|---|---|
| CAL-002 | DB-backed tenant-isolation test harness + tests for crm-service routes | tech-debt | 5×5÷3 = 8.3 | qa | no |
| CAL-003 | auth-service tests: login, token revocation, password reset single-use/expiry, roles | tech-debt | 5×5÷2 = 12.5 | qa | no |
| CAL-019 | Remove hard-coded JWT / OAuth-state fallback secrets (`"fallback_secret"` in 9 services, `platform_fallback_secret`); use shared `verifyTenantToken` and fail at boot | security | 5×5÷2 = 12.5 | backend-dev | no |
| CAL-021 | Role changes must revoke sessions: bump `tokenVersion` on role change / removal (demoted admins keep ADMIN for up to 7 days) | security | 4×5÷1 = 20 | backend-dev | no |
| CAL-004 | Security audit of `$queryRawUnsafe` uses (~8 files in campaign, calling, platform) | security | 5×4÷2 = 10 | security-reviewer | no |
| CAL-006 | Webhook tests: signature + idempotency for Stripe, Vapi, Resend, GHL | tech-debt | 5×4÷3 = 6.7 | qa | no |

## Next

| ID | Title | Type | Owner |
|---|---|---|---|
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
| CAL-017 | Schema/migration drift: `Contact @@unique([organizationId, ghlContactId])` exists in schema.prisma but no migration creates it (DB allows duplicate GHL contacts per org); plus index-name drift on 6 tables. Add an additive migration, then make the CI drift check blocking | bug | db-migration |
| CAL-020 | Password-reset hardening: hash stored tokens, invalidate a user's other tokens on reset, atomic single-use | security | backend-dev |
| CAL-022 | Stop returning internal `error.message` on 500s (auth-service register/login, then other services) | security | backend-dev |
| CAL-014 | Review `.gitignore`: blanket `*md`, `*.env.example`, `*.gitignore` rules hide new docs and env templates (factory paths already exempted) | tech-debt | devops |

## Parking lot

_Feature proposals accepted for after launch go here._

## Done

| ID | Title | Type | Owner | Notes |
|---|---|---|---|---|
| CAL-001 | Software factory phase 1 (CLAUDE.md, agents, CI, deploy guard) | tech-debt | devops | PR #1, merged 2026-11-28 |
| CAL-005 | `npm ci` reproducible: synced root `package-lock.json` | tech-debt | devops | PR #1, merged 2026-11-28 |
