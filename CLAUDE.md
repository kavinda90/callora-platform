# CLAUDE.md — Callora (by Redot Global)

Read this before touching code. It is the short operating manual for every agent.
The full feature history (waves A–G, F1–F8, O1–O4) lives in
`docs/history/CLAUDE_FULL_2026-11.md` — read a section there only when your task touches that feature.

> Product name is **Callora**. "EzLeadsAI" is retired: never use it in code, UI, emails or comments.

---

## 1. What Callora is

Multi-tenant SaaS for AI lead generation and outreach:
Google Places (discover) → Gemini (score / qualify / summarise) → Vapi (outbound AI calls) + cold email,
feeding a built-in CRM (contacts, deals, tasks, notes), with Stripe billing (plans + metered PAYG),
GoHighLevel sync, and a super-admin platform layer. **Status: not live; development resuming Nov 2026.**

---

## 2. Repo map (actual, verified 2026-11-28)

| Path | What |
|---|---|
| `services/<name>/` | 10 Express + TS services (ports 4000–4009). Each has `src/app.ts` (`createApp`) and `src/index.ts`. |
| `bundles/{edge,core,io}/` | Production packaging: imports services' `dist/app.js` into 3 processes. |
| `shared/` | `@callora/shared`: Prisma schema + client, auth, quota, secrets, observability, types. |
| `shared/src/prisma/schema.prisma` | **The** schema (80 models). Migrations in `shared/src/prisma/migrations/`. |
| `frontend/` | Next.js 16 / React 19 app. Tenant app **and** admin (`src/app/admin/`). Own `package-lock.json`, not an npm workspace. |
| `tests/` | Root cross-cutting tests (e.g. `no-tenant-key-leak.test.ts`). |
| `scripts/` | Backup/PITR, DR drills, load tests, VPS bootstrap, `run-all-tests.js`. |
| `docs/` | Runbooks (`deployment/`, `ops/`), public API docs (`public/`), factory docs (`factory/`). |
| `legacy_cli/` | Archived. Read-only. |

There is **no** `backend/` monolith and **no** top-level `admin/` app any more — ignore older docs that mention them.

### Services

| Service | Port | Owns | Vendor |
|---|---|---|---|
| api-gateway | 4000 | Routing, CORS, tenant JWT, rate limits, spend-cap middleware. Proxy only. | — |
| auth-service | 4001 | Register/login, JWT, password reset, developer API keys, tenant audit log | — |
| campaign-service | 4002 | Campaigns, settings, onboarding, coaching, analytics-pro; most BullMQ workers | — |
| lead-service | 4003 | Leads, Places discovery, Gemini scoring/qualification, enrichment, blacklist | Places, Gemini |
| calling-service | 4004 | Vapi calls, webhooks, call config, compliance (DNC/consent/windows), numbers, calendars | Vapi |
| crm-service | 4005 | Contacts, notes, tasks, deals, privacy/GDPR, GHL integration, tenant webhooks | GHL |
| billing-service | 4006 | Stripe checkout/portal/webhook, metered usage, dunning, spend caps | Stripe |
| platform-service | 4007 | Super-admin: orgs, plans, metrics, secrets, anomalies, unit economics | — |
| notification-service | 4008 | All email: transactional templates, cold email, sequences, replies | SMTP, Resend |
| analytics-service | 4009 | `/api/stats`, `/api/analytics` (read-only) | — |

**Route map source of truth:** `services/api-gateway/src/index.ts` (prefix → service). Don't duplicate it here.

**Bundles (prod):** edge = gateway + auth + platform · core = campaign + lead + crm + analytics + workers ·
io = calling + billing + notification. See `docker-compose.compact.yml`.

---

## 3. Commands

```bash
# Full stack (dev)
docker compose up

# Install (root workspaces: shared, services/*, bundles/*)
npm ci
npm run prisma:generate -w @callora/shared
npm run build -w @callora/shared          # services typecheck against shared/dist

# Typecheck one service / everything
npx tsc -p services/lead-service --noEmit
npm run build --workspaces --if-present  # shared → services → bundles (order matters)

# Tests (vitest, mocks Prisma — no DB needed)
npm run test:all                          # every workspace with a test script + root tests
npm test -w @callora/calling-service

# Frontend (separate install)
cd frontend && npm ci && npx tsc --noEmit && npm run lint && npm run dev

# Database
npx prisma migrate dev --schema=shared/src/prisma/schema.prisma --name <description>
npx prisma migrate deploy --schema=shared/src/prisma/schema.prisma
```

Seeds: `docker compose exec platform-service npm run seed:plans` / `seed:admin`.

---

## 4. Non-negotiable rules (security + compliance)

1. **Tenant isolation.** Every query is scoped to the caller's `organizationId` from the verified JWT
   (`req.user`). Never trust an org ID from the body, query or headers.
2. **Vendor secrets are platform-owned.** Fetch via `getSecret()` / the service's `getServiceSecret()`
   (writes `KeyAccessLog`). Never read vendor keys from `process.env` in business logic, never return them
   (not even masked), never log them. Non-secret config from `process.env` is fine.
3. **Two auth planes.** Tenant JWT (`NEXTAUTH_SECRET`) vs platform JWT (`PLATFORM_JWT_SECRET`). Only
   platform-service verifies the platform secret; it must never be set on tenant-facing containers.
4. **Before any cost-incurring action** (call, Places query, Gemini tokens, email send): check quota
   (`assertWithinQuota`) **and** spend cap; record usage after (`recordUsage` / `meterAndCharge`).
5. **Before any outbound dial:** DNC scrub (org + global), consent and call-window checks in
   `calling-service/src/compliance/`. Cold email must honour suppression lists. These are legal
   requirements (TCPA, CASL) — never bypass, even in "temporary" code.
6. **Webhooks verify signatures** (Stripe, Vapi, Resend, GHL) and are idempotent. Raw-body routes
   (e.g. `/api/billing/webhook`) must stay before any JSON body parser.
7. **Platform mutations write `AuditLog`.**
8. Password-reset tokens are single-use and expire. Never weaken auth to make a test pass.

---

## 5. Conventions

- Strict TypeScript. No `any` — use `unknown` + narrowing. No `@ts-ignore` without a comment explaining why.
- Backend services compile to CommonJS; relative imports use the `.js` extension.
- Vendor wrappers are classes/modules that take credentials from `getSecret()`, wrapped in the circuit breaker
  and `timeVendorCall` where one exists.
- Prisma client for data access. Raw SQL only via tagged `$queryRaw` (parameterised) — never
  `$queryRawUnsafe` with interpolated input.
- Schema change ⇒ new migration (never edit an existing migration) ⇒ `prisma generate`.
- Email HTML lives only in `notification-service/src/emails/` (shared `_layout.ts`). Only notification-service
  imports `nodemailer`; others POST `/internal/send-email`.
- Frontend: server components by default; API calls go through Server Actions in `frontend/src/app/actions/`,
  never `fetch()` from client components. New route ⇒ register in the owning service **and** add the
  Server Action. UI uses shadcn/ui + lucide icons. Light mode only.
- Naming: camelCase fields/JSON, SCREAMING_SNAKE enums, `camelCase.ts` libs, `kebab-case.ts` routes.
- Don't add dependencies without a reason written in the PR description.

---

## 6. Ownership boundaries (for parallel agents)

| Role | May edit | Must not edit |
|---|---|---|
| backend-dev | `services/<one service>/**` per task | other services, `shared/src/prisma/**`, frontend |
| frontend-dev | `frontend/src/**` | services, schema |
| db-migration | `shared/src/prisma/schema.prisma`, new migration folders, `shared/src/types/**` | app code, existing migrations |
| qa | `**/__tests__/**`, `tests/**`, vitest configs | production code |
| devops | `.github/**`, `docker-compose*.yml`, `bundles/*/Dockerfile`, `Caddyfile`, `scripts/**`, `docs/ops/**` | app code |
| product-owner / researcher | `docs/backlog.md`, `docs/proposals/**`, `docs/decisions.md` | code |
| architect / security-reviewer | `docs/plans/**`, `docs/reviews/**` only | code |

A change spanning several areas is split into tasks, each owned by one role. Shared package changes
(`shared/src/**` outside prisma) need the architect's sign-off in the plan.

---

## 7. Off limits without explicit human instruction

- Existing files in `shared/src/prisma/migrations/`
- `.github/workflows/deploy.yml`, production `.env*`, `Caddyfile` domains, anything that touches the live VPS
- Merging to `main`, force-pushing, deleting branches
- `legacy_cli/`, `node_modules/`, `docs/history/`
- Disabling compliance checks, auth, signature verification or spend caps — for any reason

---

## 8. How work flows here

See `docs/factory/WORKFLOW.md`. Short version: proposal → backlog item → plan → build on a branch →
tests → security review → **human merges**. Shared state lives in files, not chat:
`docs/backlog.md`, `docs/decisions.md`, `docs/proposals/`, `docs/plans/`, `docs/reviews/`.

---

## 9. Known state (2026-11-28)

- Backend + frontend typecheck clean (after `shared` is built).
- Tests: 11 unit test files (api-gateway, billing, calling, campaign, lead, platform) + 1 root test.
  **No tests** for auth, crm, notification, analytics, shared, frontend. No DB-backed tenant-isolation test.
- Frontend ESLint: ~220 errors (non-blocking in CI until cleaned up).
- Some docs reference files that don't exist (`docs/ops/SECRETS.md`, `COMPACT_DEPLOY.md`,
  `INCIDENT_PLAYBOOK.md`, `docs/architecture/MICROSERVICES_PLAN.md`, per-service `AGENT.md`) and older
  docs still say "EzLeadsAI" — cleanup is on the backlog.
- `$queryRawUnsafe` is used in ~8 analytics/RAG files — each needs a security review for interpolated input.
- 2FA is not implemented in auth-service.
- Gemini setup is duplicated across lead, calling and notification services — a shared LLM provider is on the backlog.
