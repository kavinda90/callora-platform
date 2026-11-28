# CLAUDE.md — Callora by Redot Global

This file is the single source of truth for every Claude Code agent working in this repository. Read it fully before touching any code.

---

## Product Name

**Callora** — by Redot Global (redot.global)

> ⚠️ The old name "EzLeadsAI" is **retired**. Never use it in new code, UI text, emails, page titles, meta tags, error messages, comments, or variable names. Always use "Callora".

---

## What Callora Does

Callora is a **multi-tenant SaaS platform for AI-powered lead generation**. The core pipeline is:

1. **Google Places API** — discovers businesses by location/keyword
2. **Gemini AI** — qualifies leads and summarizes call outcomes
3. **Vapi.ai** — places outbound AI phone calls to prospects

Tenants create campaigns, the system auto-dials leads, and results flow into a built-in CRM (contacts, deals, tasks, notes). The platform layer (super-admin) manages organizations, plans, billing, and quotas.

---

## Repository Structure

```
EzLeadsAI/                    ← repo root (ignore folder name, product is Callora)
├── services/                 ← Microservices (api-gateway + 9 domain services, ports 4000-4009)
│   ├── api-gateway/          ← port 4000, JWT validation, CORS, proxies to services
│   ├── auth-service/         ← port 4001
│   ├── campaign-service/     ← port 4002 (BullMQ workers)
│   ├── lead-service/         ← port 4003 (Places + Gemini)
│   ├── calling-service/      ← port 4004 (Vapi)
│   ├── crm-service/          ← port 4005 (contacts/deals/tasks/notes)
│   ├── billing-service/      ← port 4006 (Stripe)
│   ├── platform-service/     ← port 4007 (super-admin)
│   ├── notification-service/ ← port 4008 (SMTP/email templates)
│   └── analytics-service/    ← port 4009 (stats)
├── shared/                   ← @callora/shared — Prisma client, types, JWT/quota helpers
├── backend/                  ← LEGACY monolith Express.js API (port 4000) — see note below
│   ├── src/
│   │   ├── index.ts          ← server entry point, all route registrations
│   │   ├── routes/           ← tenant API route handlers
│   │   │   ├── auth.ts
│   │   │   ├── campaigns.ts
│   │   │   ├── leads.ts
│   │   │   ├── contacts.ts
│   │   │   ├── deals.ts
│   │   │   ├── tasks.ts
│   │   │   ├── notes.ts
│   │   │   ├── stats.ts
│   │   │   ├── analytics.ts
│   │   │   ├── blacklist.ts
│   │   │   ├── settings.ts
│   │   │   ├── billing.ts
│   │   │   ├── vapi-sync.ts
│   │   │   ├── demo.ts
│   │   │   └── platform/     ← super-admin routes
│   │   │       ├── auth.ts
│   │   │       ├── organizations.ts
│   │   │       ├── plans.ts
│   │   │       └── metrics.ts
│   │   ├── services/
│   │   │   ├── gemini.ts     ← Gemini 2.5 (lead qualification + call summary)
│   │   │   ├── places.ts     ← Google Places API (business discovery)
│   │   │   ├── vapi.ts       ← Vapi.ai outbound call orchestration
│   │   │   └── stripe.ts     ← Stripe billing
│   │   ├── workers/
│   │   │   ├── index.ts      ← boots all workers
│   │   │   ├── campaignWorker.ts   ← BullMQ: runs campaigns, calls leads
│   │   │   └── trialExpiryWorker.ts ← BullMQ: handles trial → expired transitions
│   │   ├── middleware/
│   │   │   ├── auth.ts       ← tenant JWT validation → req.user
│   │   │   └── platformAuth.ts ← platform JWT validation → req.platformUser
│   │   ├── lib/
│   │   │   ├── prisma.ts     ← singleton Prisma client
│   │   │   ├── queue.ts      ← BullMQ Redis connection + queue definitions
│   │   │   ├── quota.ts      ← assertWithinQuota(), recordUsage()
│   │   │   ├── audit.ts      ← AuditLog writes
│   │   │   ├── email.ts      ← nodemailer/send wrapper
│   │   │   └── validateApiKeys.ts
│   │   ├── emails/           ← HTML email templates (layout + templates)
│   │   │   ├── _layout.ts
│   │   │   ├── welcome.ts
│   │   │   ├── qualifiedLead.ts
│   │   │   ├── trialExpiry.ts
│   │   │   └── passwordReset.ts
│   │   └── __tests__/
│   │       └── tenant-isolation.test.ts
│   ├── prisma/
│   │   └── schema.prisma     ← single source of truth for DB schema
│   └── package.json
├── frontend/                 ← Tenant-facing Next.js app (port 3000)
│   └── src/
│       ├── app/
│       │   ├── (auth)/       ← login, register, forgot-password, reset-password
│       │   ├── (dashboard)/  ← all authenticated tenant pages
│       │   │   ├── dashboard/
│       │   │   ├── campaigns/     ← list, new, [id]
│       │   │   ├── leads/
│       │   │   ├── contacts/      ← list, [id] detail
│       │   │   ├── pipeline/      ← deal kanban, [id] detail
│       │   │   ├── tasks/
│       │   │   ├── follow-ups/    ← follow-up config + settings
│       │   │   ├── analytics/     ← charts: call volume, cost, outcome, funnel
│       │   │   ├── blacklist/
│       │   │   ├── billing/
│       │   │   ├── settings/
│       │   │   └── demo/
│       │   ├── (marketing)/  ← landing page, pricing
│       │   ├── terms/
│       │   ├── privacy/
│       │   └── actions/      ← Next.js Server Actions (all backend API calls)
│       └── auth.ts           ← NextAuth config (JWT, accessToken, organizationId)
├── admin/                    ← Super-admin Next.js app (port 3001)
│   └── src/app/
│       ├── login/
│       ├── page.tsx          ← dashboard/metrics
│       ├── tenants/          ← list, [id] detail + StatusControls
│       └── plans/
├── docs/
│   └── setup/
│       └── PLATFORM_SETUP.md ← platform run-book
└── legacy_cli/               ← ARCHIVED. Reference only. Never modify.
```

> **Note on `backend/`:** The monolith is retained for reference until Phase 4 of the
> microservices migration is fully verified in production, then it will be deleted.
> All new code belongs in `services/<name>/`.

---

## Microservices Architecture

Callora is migrating from the `backend/` Express monolith to 9 independent services + an `api-gateway`, plus a shared `@callora/shared` package. Plan of record: [docs/architecture/MICROSERVICES_PLAN.md](docs/architecture/MICROSERVICES_PLAN.md). The monolith stays alive during the migration (Phases 1–4) and is deleted only after Phase 4.

Each service lives at `services/<name>/` with its own `src/index.ts`, `package.json`, `tsconfig.json`, and `AGENT.md`. All services share one PostgreSQL instance and the Prisma client/schema in `shared/src/prisma/`. Inter-service traffic uses HTTP (sync) or BullMQ (async) and never goes through the gateway.

| Service | Port | Owns | External APIs |
|---|---|---|---|
| api-gateway | 4000 | Routing, CORS, JWT validation, rate limiting; proxy only | — |
| auth-service | 4001 | Tenant register/login, JWT issuance, password reset | — |
| campaign-service | 4002 | Campaign CRUD, BullMQ campaign + trial-expiry workers | — |
| lead-service | 4003 | Lead CRUD, Places scraping, Gemini qualification, Blacklist | Google Places, Gemini |
| calling-service | 4004 | Vapi outbound calls, CallLog, Vapi webhook, vapi-sync | Vapi.ai |
| crm-service | 4005 | Contacts, Notes, Tasks, Deals | — |
| billing-service | 4006 | Stripe Checkout, Portal, webhook, Subscription lifecycle | Stripe |
| platform-service | 4007 | PlatformUser auth, Orgs, Plans, Metrics, AuditLog (admin app) | — |
| notification-service | 4008 | Transactional email (templates + SMTP `POST /internal/send-email`); Resend webhook; cold-email pool ops, sequences, sends (Wave A) | Nodemailer/SMTP, Resend HTTP API |
| analytics-service | 4009 | `/api/stats` + `/api/analytics` aggregations (read-only) | — |

Ownership boundaries (enforced via each service's `AGENT.md`):
- A service touches only files under its own `services/<name>/` folder.
- Only **notification-service** imports `nodemailer`; everyone else POSTs `http://notification-service:4008/internal/send-email`.
- Only **platform-service** verifies `PLATFORM_JWT_SECRET`; that secret must not be set on any tenant-facing service container.
- The Stripe webhook (`/api/billing/webhook`) keeps its raw body — the gateway must not parse JSON for that path.

### Deployment Topology (planned, Wave 3)

The 9-services-plus-gateway layout above is the **logical** model and stays unchanged at the
code level. For production, services will be packed into **3 runtime bundles** to reduce
server footprint and inter-process chatter:

| Bundle | Contains | Why grouped |
|---|---|---|
| **edge** | `api-gateway` | Sole public ingress; terminates TLS, enforces CORS, validates JWT, applies rate limits. |
| **core** | `auth-service`, `campaign-service`, `crm-service`, `platform-service`, `analytics-service`, `billing-service` | Stateless request/response + DB-bound services. Share a single Node process pool, all use Prisma. |
| **io** | `lead-service`, `calling-service`, `notification-service` | Outbound vendor I/O (Places, Gemini, Vapi, SMTP). Isolated so a slow upstream never starves core API requests. |

Each bundle is one container/process; services inside a bundle still register their own
Express routers and own their own ports for in-process routing. Logical service boundaries
(ownership in `AGENT.md`) remain authoritative — the bundling is purely a deployment concern.
Compose / Helm definitions for the 3-bundle layout will arrive in Wave 3.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Backend runtime | Node.js + TypeScript (tsx watch in dev, tsc in prod) |
| Backend framework | Express.js |
| ORM | Prisma (PostgreSQL) |
| Database | PostgreSQL |
| Job queue | BullMQ + Redis |
| Frontend | Next.js 14+ (App Router) |
| Frontend auth | NextAuth.js (JWT strategy) |
| Admin app | Next.js 14+ (App Router) |
| AI qualification | Google Gemini 2.5 (`@google/generative-ai`) |
| Lead discovery | Google Places API |
| Outbound calling | Vapi.ai |
| Billing | Stripe (Checkout + Webhooks) |
| Email | Nodemailer (custom HTML templates) |
| Containerisation | Docker Compose |

---

## All API Routes

### Tenant Routes (require `Authorization: Bearer <tenant_jwt>`)
```
POST   /api/auth/login
POST   /api/auth/register
POST   /api/auth/forgot-password
POST   /api/auth/reset-password

GET    /api/campaigns
POST   /api/campaigns
GET    /api/campaigns/:id
PATCH  /api/campaigns/:id
DELETE /api/campaigns/:id

GET    /api/leads
POST   /api/leads/csv-upload
GET    /api/leads/:id
PATCH  /api/leads/:id

GET    /api/contacts
POST   /api/contacts
GET    /api/contacts/:id
PATCH  /api/contacts/:id
DELETE /api/contacts/:id

GET    /api/deals
POST   /api/deals
PATCH  /api/deals/:id
DELETE /api/deals/:id

GET    /api/tasks
POST   /api/tasks
PATCH  /api/tasks/:id
DELETE /api/tasks/:id

GET    /api/notes
POST   /api/notes
DELETE /api/notes/:id

GET    /api/stats
GET    /api/analytics
GET    /api/blacklist
POST   /api/blacklist
DELETE /api/blacklist/:id

GET    /api/settings
PATCH  /api/settings

POST   /api/vapi/webhook
GET    /api/vapi/sync

POST   /api/billing/checkout
POST   /api/billing/portal
POST   /api/billing/webhook   ← raw body, before express.json()

GET    /api/demo/...

/health  ← no auth, returns { status: "ok" }
```

### Platform Routes (require `PLATFORM_JWT_SECRET`)
```
POST   /api/platform/auth/login

GET    /api/platform/organizations
GET    /api/platform/organizations/:id
PATCH  /api/platform/organizations/:id/status

GET    /api/platform/plans
POST   /api/platform/plans
PATCH  /api/platform/plans/:id

GET    /api/platform/metrics
```

---

## Data Models (Prisma Schema Summary)

**Multi-tenancy root**: `Organization` — everything belongs to an org.

> **Note:** Tenants no longer supply API keys. The legacy `ApiKey` model is removed.
> All upstream credentials (Google Maps, Gemini, Vapi, Stripe, SMTP) are platform-owned
> and accessed exclusively via `@callora/shared`'s `getSecret()`.

```
Organization
  ├── users[]           (User: ADMIN | MEMBER | VIEWER)
  ├── campaigns[]       (Campaign: AI | CSV; DRAFT→RUNNING→COMPLETED/PAUSED_QUOTA/FAILED)
  │     └── leads[]
  ├── leads[]           (Lead: NEW→CALLED→QUALIFIED/DISQUALIFIED/PENDING_RETRY/PENDING_FOLLOWUP)
  │     └── calls[]     (CallLog: duration, transcript, summary, vapiCallId, cost)
  ├── contacts[]        (Contact: businessName, phone, email)
  ├── notes[]           (Note: NOTE | CALL | EMAIL | STATUS_CHANGE)
  ├── tasks[]           (Task: title, dueDate, completed, assignedTo)
  ├── deals[]           (Deal: PROSPECT→QUALIFIED→PROPOSAL→NEGOTIATION→WON/LOST, value, probability)
  ├── blacklist[]       (Blacklist: phoneNumber, reason)
  ├── subscription      (Subscription → Plan; Stripe IDs; TRIALING→ACTIVE→PAST_DUE→CANCELED)
  ├── usage[]           (UsageRecord: monthly callsMade, leadsScraped, aiTokens)
  ├── vapiNumber?       (OrgVapiNumber: dedicated Vapi number per paid org; trials use shared pool)
  ├── spendCap?         (SpendCap: dailyCents, monthlyCents — hard cutoff for upstream spend)
  └── dncEntries[]      (DncEntry: phoneNumber, source, scrubbedAt — Do-Not-Call list)

Platform-level (separate from tenants):
  PlatformUser          (super-admin, separate JWT secret)
  Plan                  (FREE | STARTER | PRO | ENTERPRISE; quotas, Stripe price IDs)
  AuditLog              (actorType, actorId, action, target, metadata)
  KeyAccessLog          (service, keyName, orgId?, accessedAt — every getSecret() call)
```

**Org status lifecycle**: `TRIAL → ACTIVE → PAST_DUE / SUSPENDED / CANCELED`
- `requireAuth` middleware returns 402 for SUSPENDED/CANCELED
- Tenant signup auto-creates TRIALING subscription on FREE plan
- Upgrades via Stripe Checkout → webhook

---

## Auth System (Two Separate JWTs)

### Tenant Auth
1. Frontend calls `POST /api/auth/login` → gets JWT signed with `NEXTAUTH_SECRET`
2. NextAuth stores JWT in session: `{ accessToken, organizationId, userId, role }`
3. Server Actions read token from session → pass as `Authorization: Bearer <token>` to backend
4. Backend `auth.ts` middleware decodes → attaches `req.user = { id, organizationId, role }`

### Platform Auth
- `POST /api/platform/auth/login` → JWT signed with `PLATFORM_JWT_SECRET`
- Backend `platformAuth.ts` middleware decodes → attaches `req.platformUser`
- Admin Next.js app uses separate NextAuth instance pointing at platform endpoints

---

## Environment Variables

### Backend / Service `.env` (platform-owned secrets — see `docs/ops/SECRETS.md`)
```env
DATABASE_URL=
NEXTAUTH_SECRET=               # tenant JWT secret (shared with frontend) — REQUIRED
PLATFORM_JWT_SECRET=           # platform JWT secret (admin app + platform-service ONLY) — REQUIRED

# Secret backend selector: "env" for local dev, "aws" for prod (AWS Secrets Manager)
SECRETS_BACKEND=env

# Upstream vendor keys — REQUIRED platform secrets. Never per-tenant. Never returned via API.
GOOGLE_MAPS_API_KEY=           # REQUIRED — platform-owned
GEMINI_API_KEY=                # REQUIRED — platform-owned
VAPI_PRIVATE_KEY=              # REQUIRED — platform-owned
VAPI_PHONE_NUMBER_ID=          # REQUIRED — shared trial pool number; paid orgs auto-provision dedicated numbers

STRIPE_SECRET_KEY=             # REQUIRED
STRIPE_WEBHOOK_SECRET=         # REQUIRED
STRIPE_PRICE_FREE=
STRIPE_PRICE_STARTER=
STRIPE_PRICE_PRO=
STRIPE_PRICE_ENTERPRISE=

# Stripe metered-billing meter IDs (Model B PAYG)
STRIPE_METER_CALL_MINUTES=
STRIPE_METER_LEADS_QUALIFIED=
STRIPE_METER_NUMBER_RENTAL=

# Spend caps + trial limits (cents). Applied per-org unless overridden by SpendCap row.
DAILY_SPEND_CAP_DEFAULT_CENTS=2000
MONTHLY_SPEND_CAP_DEFAULT_CENTS=50000
TRIAL_CALL_CAP=25

TENANT_APP_ORIGIN=http://localhost:3000
ADMIN_APP_ORIGIN=http://localhost:3001
TRIAL_DAYS=14                  # optional, default 14

# Only for seeding
PLATFORM_ADMIN_EMAIL=
PLATFORM_ADMIN_PASSWORD=
PLATFORM_ADMIN_NAME=
```

### Frontend `.env`
```env
NEXTAUTH_URL=http://localhost:3000
NEXTAUTH_SECRET=               # same as backend
API_URL=http://localhost:4000  # server-side (SSR)
NEXT_PUBLIC_API_URL=http://localhost:4000  # client-side
# In Docker: NEXT_PUBLIC_API_URL=http://backend:4000
```

### Admin `.env`
```env
NEXTAUTH_URL=http://localhost:3001
NEXTAUTH_SECRET=               # same secret
NEXT_PUBLIC_PLATFORM_API_URL=http://localhost:4000
```

---

## Common Commands

### Docker (full stack recommended)
```bash
docker compose up                    # start all: DB, Redis, backend, frontend
docker compose restart backend       # restart backend only
docker compose down -v               # stop + wipe volumes
```

### Backend
```bash
cd backend
npm run dev          # tsx watch (hot reload) on port 4000
npm run build        # tsc → dist/
npm start            # node dist/index.js
npm run seed:admin   # seed platform admin user
```

### Frontend
```bash
cd frontend
npm run dev          # Next.js dev on port 3000
npm run build
npm run lint
```

### Admin
```bash
cd admin
npm run dev          # Next.js dev on port 3001
```

### Database
```bash
cd backend
npx prisma migrate dev       # create + apply migration
npx prisma migrate deploy    # apply in production
npx prisma studio            # GUI on port 5555
npx prisma generate          # regenerate client after schema change
```

---

## Key Coding Conventions

### TypeScript
- Strict TypeScript throughout. No `any` unless absolutely unavoidable — prefer `unknown` + narrowing.
- ESM imports with `.js` extension on relative imports (even for `.ts` source files): `import x from './lib/prisma.js'`
- Vendor wrappers are classes (e.g. `GeminiService`, `VapiService`). Instantiate with credentials returned from `getSecret()` — never with values pulled directly from `process.env` or from any tenant-controlled field.

### Backend Patterns
- All tenant routes must extract `req.user` from the `requireAuth` middleware — never trust client-supplied org IDs.
- Always scope DB queries to `organizationId`: `prisma.lead.findMany({ where: { organizationId: req.user.organizationId } })`
- Check quota before consuming resources: `await assertWithinQuota(organizationId, 'call')` then `await recordUsage(organizationId, 'call', 1)`
- Write to `AuditLog` for any data mutation on the platform layer.
- Stripe webhook route (`/api/billing/webhook`) must be registered **before** `express.json()` — it needs raw body for signature verification. This is already correct in `index.ts`. Do not reorder routes.

### Frontend Patterns
- All API calls from frontend go through **Server Actions** in `src/app/actions/` — never `fetch()` directly in client components.
- Server Actions read the session token with NextAuth's `getServerSession` and forward it to the backend.
- Use Next.js App Router conventions: server components by default, `'use client'` only when needed (forms, interactive charts).
- Route groups: `(auth)` for unauthenticated pages, `(dashboard)` for authenticated, `(marketing)` for public pages.

### Database / Prisma
- Always run `npx prisma generate` after changing `schema.prisma`.
- Never write raw SQL — use Prisma client exclusively.
- Migrations live in `backend/prisma/migrations/` — commit them.

### Naming
- Database model fields: `camelCase`
- API JSON keys: `camelCase`
- Enum values: `SCREAMING_SNAKE_CASE`
- Files: `camelCase.ts` for services/lib, `kebab-case.ts` for routes

---

## Background Workers (BullMQ)

Two workers boot on server start via `workers/index.ts`:

**`campaignWorker`** — processes `campaign:call` jobs:
1. Loads campaign + org from DB; resolves vendor credentials via `getSecret()` (platform-owned)
2. Marks campaign `RUNNING`
3. For each leadId: checks quota + spend cap + DNC scrub → calls Vapi (using org's `OrgVapiNumber` if paid, else shared trial pool) → polls for result → runs Gemini summarization → updates Lead status + CallLog → sends `qualifiedLead` email if score ≥ threshold
4. On quota or spend-cap exhaustion: marks campaign `PAUSED_QUOTA`
5. On completion: marks campaign `COMPLETED`

**`trialExpiryWorker`** — scheduled: checks orgs where trial has ended → transitions status to `PAST_DUE` → sends expiry email.

Redis connection config is in `lib/queue.ts`.

---

## Email Templates

Templates are TypeScript functions that return HTML strings. All use `_layout.ts` for the outer shell (header, footer, branding).

| File | Trigger |
|---|---|
| `welcome.ts` | New tenant registration |
| `qualifiedLead.ts` | Lead qualifies (interest score ≥ threshold) |
| `trialExpiry.ts` | Trial period ends |
| `passwordReset.ts` | Forgot password flow |

Use `sendEmail()` from `lib/email.ts` — never import nodemailer directly in routes/workers.

---

## Agent Roles & Ownership Boundaries

When running sub-agents in parallel, keep these boundaries clean:

| Agent Role | Owns | Never Touches |
|---|---|---|
| Backend Engineer | `backend/src/routes/`, `backend/src/services/`, `backend/src/lib/` | Frontend, Admin, Prisma schema without migration |
| Frontend Engineer | `frontend/src/app/`, `frontend/src/` | Backend routes, Admin |
| Admin Engineer | `admin/src/` | Frontend, Backend business logic |
| DB/Schema Agent | `backend/prisma/schema.prisma` + migrations | Application code |
| Worker Agent | `backend/src/workers/` | Routes, Frontend |
| QA Agent | `backend/src/__tests__/` | Production code (read-only) |

---

## Off Limits — Do Not Modify Without Explicit Instruction

- `legacy_cli/` — archived, read-only reference
- `backend/prisma/migrations/` — never edit migration files directly, only add new ones via `prisma migrate dev`
- Stripe webhook route ordering in `backend/src/index.ts` — billing route must stay before `express.json()`
- `PLATFORM_JWT_SECRET` handling — never expose to tenant routes
- Any file in `node_modules/`

---

## Current Product State (as of last update)

### Built & Working
- Multi-tenant auth (register, login, JWT, roles)
- Campaign management (AI + CSV types)
- Google Places lead discovery
- Gemini AI lead qualification
- Vapi.ai outbound calling with call logging
- Follow-up automation (retry logic, follow-up scheduling)
- CRM: Contacts, Notes, Tasks, Deals (pipeline/kanban)
- Analytics dashboard (call volume, cost breakdown, outcome funnel)
- Blacklist management
- Platform admin (tenant management, plan management, metrics)
- Stripe billing (Checkout, Customer Portal, Webhooks)
- Trial lifecycle (TRIALING → ACTIVE → PAST_DUE)
- Email notifications (welcome, qualified lead, trial expiry, password reset)
- Quota enforcement per plan tier
- Audit logging (platform actions)
- Docker Compose full-stack setup

### Production Hardening (Waves 1-4 — complete)
- 3-bundle compact deploy (`edge`/`core`/`io`) under `bundles/` + `docker-compose.compact.yml`; 512 MiB / 0.75 vCPU per bundle
- Centralized `getSecret()` in `@callora/shared/secrets` (env backend in dev, AWS Secrets Manager in prod) with TTL cache + `KeyAccessLog`
- Per-org Vapi number auto-provisioning for paid orgs; shared trial-pool numbers
- Stripe metered billing (Model B PAYG) with per-org daily/monthly spend caps + auto-suspend
- Anomaly detector (rolling-baseline x `ANOMALY_MULTIPLIER`) with per-org overrides
- Platform-wide DNC scrub on every campaign tick
- Circuit breakers around Gemini, Vapi, Google Places (env-flag bypass for incident response)
- Ops docs: `docs/ops/SECRETS.md`, `docs/ops/COMPACT_DEPLOY.md`, `docs/ops/INCIDENT_PLAYBOOK.md`

### Known Incomplete / TODO Areas
- No automated test coverage beyond `tenant-isolation.test.ts`
- Admin app is minimal (no charts, no audit log viewer)
- No 2FA implementation (field exists in PlatformUser but unused)
- Marketing landing page and pricing page are stubs
- Legacy `backend/` monolith retained until Phase 4 verification completes, then deletes

---

## Security Rules (Always Follow)

1. **Tenant isolation is non-negotiable** — every query must be scoped to `req.user.organizationId`. A tenant must never see another tenant's data.
2. **API keys are platform secrets only** — never stored per-tenant, never returned in any API response (not even masked), and never logged. Always fetched via `@callora/shared`'s `getSecret()` (which writes to `KeyAccessLog`). Reading `process.env.GOOGLE_MAPS_API_KEY` (or any other vendor key) directly inside service business logic is forbidden — it bypasses the audit trail and the AWS-Secrets-Manager backend.
3. **Platform routes are fully separate** — use `platformAuth` middleware, not `requireAuth`. Never mix them.
4. **Password reset tokens** expire and are single-use (see `PasswordResetToken` model).
5. **Stripe webhooks** must verify signature with `STRIPE_WEBHOOK_SECRET` before processing.
6. **Spend caps are enforced server-side** — every upstream-cost action (Vapi call, Gemini token, Places query) must check the org's `SpendCap` before dispatch and abort with a clear error if exceeded.
7. **DNC scrub is mandatory** — before any outbound dial, the calling-service must verify the target number is not in `DncEntry` for the org or globally.

---

## AI Agent Instructions

- **Assume multi-tenancy by default.** Any new feature touching data must scope to `organizationId`.
- **Check quota AND spend cap** before any action that consumes calls, leads, AI tokens, or vendor spend.
- **Always fetch upstream credentials via `getSecret()` from `@callora/shared`.** Never read `process.env` directly for vendor keys (Google Maps, Gemini, Vapi, Stripe, SMTP) inside service business logic — it bypasses the secrets backend abstraction and the `KeyAccessLog` audit trail. Reading `process.env` for non-secret config (ports, URLs, feature flags) is fine.
- **Never expose vendor keys to the tenant API surface.** No GET endpoint may return them (even masked); no Server Action may forward them; no email/log line may include them.
- **Never rename or migrate away from Callora branding.** EzLeadsAI is dead.
- **When adding a new route**, register it in the owning service's `src/index.ts` and add the corresponding Server Action in `frontend/src/app/actions/`.
- **When changing Prisma schema**, always create a migration (`npx prisma migrate dev --name <description>`) and regenerate the client.
- **When adding a new secret**, follow the steps in `docs/ops/SECRETS.md` (env.example → service config manifest → deploy).
- **Prefer server components** in Next.js. Only use `'use client'` when the component needs browser APIs or React hooks.
- **When in doubt about a feature**, check `docs/setup/PLATFORM_SETUP.md` for the platform run-book.
- **Do not introduce new dependencies without good reason.** Prefer using what's already in the stack.
- **Keep email templates inside notification-service** — do not create inline HTML strings in routes or workers, and do not import `nodemailer` outside notification-service.

---

## Cold Email — Wave A (live, foundation only)

Wave A ships the foundation needed to send cold sequences from a Callora-managed sender pool. Worker that actually dispatches sends + tracking pixels + Gemini personalization land in Wave B and beyond.

**What's live:**
- Pool models: `ColdEmailDomain`, `ColdEmailSender`, `ColdEmailDomainReputation`
- Sequence models: `ColdSequence`, `ColdSequenceStep`, `ColdRecipient`, `ColdSend`
- Verification cache: `ColdEmailVerification` (free MX-lookup verifier — no API cost)
- Resend HTTP client (`services/notification-service/src/lib/resendClient.ts`) for `/domains` and `/emails`
- Sender allocator (`services/notification-service/src/lib/senderPool.ts`) with sticky per-recipient affinity
- Routes:
  - `POST/GET/PATCH /api/cold-email/admin/domains[/:id]` — admin token gated, registers + verifies pool domains via Resend
  - `POST /api/cold-email/admin/domains/:id/verify` — re-checks SPF/DKIM/DMARC
  - `POST/PATCH/DELETE /api/cold-email/admin/domains/:id/senders` and `/admin/senders/:id`
  - `POST/GET/PATCH /api/cold-email/sequences[/:id]` — tenant CRUD
  - `POST /api/cold-email/sequences/:id/steps`, `PATCH/DELETE /:stepId`
  - `POST /api/cold-email/sequences/:id/recipients` — bulk add by emails or contactIds; suppression-scrubbed
  - `POST /api/cold-email/sequences/:id/launch` — runs free verification, marks ACTIVE, stamps nextSendAt
  - `POST /api/cold-email/sequences/:id/{pause,resume}`
  - `POST /api/cold-email/sequences/_verify-preview` — UI helper

**Auth model:**
- Admin pool ops use a shared bearer token resolved from `getSecret('COLD_EMAIL_ADMIN_TOKEN')`. The api-gateway proxies `/api/cold-email/admin/*` WITHOUT tenant JWT — the admin middleware lives inside notification-service.
- Tenant routes (`/api/cold-email/sequences/*`) require the standard tenant JWT.

**Domain pool rules:**
- `callora.com` and `callora.ai` are denylisted as sender domains (transactional only).
- Every domain registered via `POST /admin/domains` is created on Resend immediately and starts in `PENDING_DNS`. SPF/DKIM/DMARC tracked separately on the row.
- Per-domain warmup ramp: starts at 20/day, default target 200/day, +20/day after verification.
- Per-mailbox cap inside a domain (default 50/day) so volume is spread across multiple senders.
- Allocator never picks a domain in `COOLDOWN` or past its current daily cap. Stickiness via `ColdRecipient.assignedSenderId` keeps the same human across the sequence.

**New secrets (add via `docs/ops/SECRETS.md` flow):**
- `RESEND_API_KEY` — pool-level Resend API key
- `RESEND_WEBHOOK_SECRET` — already required for transactional path
- `COLD_EMAIL_ADMIN_TOKEN` — random 32-byte token; rotate via secrets backend

**Wave A does NOT include yet:**
- AI opener / spam linter (Wave C)
- Reply ingestion + classification (Wave C)
- Spend cap + Stripe metered overage for email (Wave D)
- Frontend UI (Wave C)

**Run-book:** `docs/ops/COLD_EMAIL_WAVE_A.md`

## Cold Email — Wave B (live, sends actually fire)

Wave B turns the queued recipients from Wave A into real outbound sends, with per-recipient tracking and auto-defense against domain burn.

**What's live:**
- BullMQ queues: `cold-sequence-tick` (60s repeatable), `cold-send` (per-recipient), `cold-warmup` (24h repeatable)
- Workers (`services/notification-service/src/workers/`):
  - `coldSequenceTickWorker` — scans `ColdRecipient WHERE status=ACTIVE AND nextSendAt<=now()`, defers out-of-window rows, enqueues per-recipient send jobs with random 0–60s jitter
  - `coldSendWorker` — sticky sender allocation, suppression re-check, quota gate (`meterAndCharge('EMAIL', 1)`), Handlebars merge-tag render, threading via `In-Reply-To`, Resend dispatch, advance `currentStep` + `nextSendAt`
  - `coldWarmupWorker` — daily ramp `dailyCapCurrent +warmupRampPerDay` toward `dailyCapTarget`, auto-promote WARMING→ACTIVE; auto-restore COOLDOWN→WARMING with halved cap when window expires
- Render pipeline (`lib/coldEmailRender.ts`):
  - Click rewrite → every `<a href>` wrapped through `/api/cold-email/track/click/:sendId/:hash`
  - Tracking pixel injected on step 1+ ONLY (skipped on step 0 to avoid spam-filter "first-touch HTML pixel" hint)
  - One-click unsubscribe footer with JWT token + `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers (RFC 8058)
- Sending window helper (`lib/coldEmailWindow.ts`) — timezone-aware, no moment-tz dep
- Public tracking endpoints (no auth, HMAC-signed URLs): `/api/cold-email/track/open/:sendId/:hash.gif`, `/api/cold-email/track/click/:sendId/:hash`
- Resend webhook (`/api/email/webhook/resend`) extended to map `ColdSend` rows by `providerMessageId`. On bounce → recipient → BOUNCED, domain `reputationScore -2`. On complaint → recipient → UNSUBSCRIBED, score `-10`; if score < 50 the domain auto-flips to COOLDOWN for 24h.

**New env / secret:**
- `COLD_EMAIL_TRACK_SECRET` — HMAC secret for tracking URL hashes (falls back to `NEXTAUTH_SECRET` if unset; set explicitly in prod)
- `PUBLIC_GATEWAY_URL` — base URL recipients see in tracking + unsubscribe links (e.g. `https://api.callora.com`); falls back to `APP_URL`

**State machine guarantees:**
- Recipient state transitions are idempotent — `cold-send` job ID is `cold-send:{recipientId}:{currentStep}`, so a re-tick within the same step is a no-op.
- BullMQ retries (3 attempts, exponential backoff) re-render and re-call Resend; `ColdSend` rows are written BEFORE the Resend call so a retry updates in place.
- A failed Resend response throws so BullMQ retries; after max attempts the row stays as `FAILED`, `currentStep` does NOT advance.
- Quota exhaustion `PAUSED`s the entire sequence (not just the recipient) — tenant must `POST /resume` after upgrading or new period.

**Wave B does NOT include yet:**
- Spend cap + Stripe metered overage (Wave D)
- Frontend UI (Wave C)
- Google Postmaster pull for true reputation roll-up (Wave D — current scoring is delta-based off webhook events)

## Cold Email — Wave C (live, AI personalization + reply automation)

Wave C makes cold sends feel human and turns inbound replies into CRM action.

**What's live:**
- Gemini wrapper (`lib/coldEmailAi.ts`) using `gemini-2.5-flash-lite` — same model as lead-service. Tokens metered via `meterAndCharge('GEMINI_TOKEN', n)`.
  - `generateOpener(ctx, orgId)` — 1-sentence AI opener referencing recipient.vars (businessName, industry, recentNews, etc.). Cached on `ColdRecipient.vars.aiOpener` so retries don't re-charge.
  - `classifyReply(bodyText, orgId)` — buckets to `INTERESTED | NOT_INTERESTED | OOO | UNSUBSCRIBE | QUESTION | OTHER` plus a 1-sentence summary.
- Spam linter (`lib/spamLinter.ts`) — heuristic 0–100 score: trigger phrases, ALL CAPS spans, exclamation density, link count, URL shorteners, image-only body, subject length. Score ≥ 60 blocks the send AND pauses the sequence so the tenant must edit first.
- `coldSendWorker` upgraded:
  - When `step.useAiOpener` is true → generate + cache the opener BEFORE merge-tag render so `{{aiOpener}}` interpolates
  - Lint runs after render, blocks high-risk content, marks `ColdSend.status=SKIPPED` with `skipReason='spam_lint:<score>:<codes>'`
- New schema: `ColdReply` + `ColdReplyClass` enum (migration `20260503130000_cold_email_wave_c`)
- Inbound webhook: `POST /api/cold-email/inbound/resend` (raw body, HMAC verified via `RESEND_INBOUND_SECRET`). Matches reply → `ColdSend.providerMessageId` via `In-Reply-To`/`References` headers, falls back to `(fromEmail, recipient.email)` lookup.
- `coldReplyWorker` consumes the `cold-reply` queue:
  - On `INTERESTED` → creates a CRM `Task` ("Reply from <email>") + a `Deal` in PROSPECT stage; auto-creates a stub `Contact` if none exists
  - On `UNSUBSCRIBE` → adds `EmailSuppression` (org-scoped), recipient → `UNSUBSCRIBED`
  - On `OOO` → recipient stays `ACTIVE`, `nextSendAt` pushed +7 days
  - All replies recorded; tenant can read via `GET /api/cold-email/sequences/:id/replies`
- New tenant routes:
  - `POST /api/cold-email/sequences/_lint-preview` — heuristic-only, no Gemini cost
  - `GET /api/cold-email/sequences/:id/replies` — paginated reply inbox (org-scoped)

**New secrets:**
- `GEMINI_API_KEY` — added to notification-service allow-list (already platform secret used by lead-service)
- `RESEND_INBOUND_SECRET` — separate from outbound webhook secret; configure on the Resend inbound parse endpoint

**New dependency:**
- `@google/generative-ai` added to `services/notification-service/package.json`

**Stop-on-reply guarantee:**
- The inbound webhook marks the recipient `REPLIED` immediately (synchronously) when `sequence.stopOnReply=true`, so no further sends fire while classification runs in the background.
- The `cold-reply` queue is separate from `cold-send` so a Gemini outage cannot block dispatch.

**Wave C does NOT include yet:**
- Frontend tenant UI for the inbox / template editor (parallel UI work)

## Cold Email — Wave D (live, billing + reputation + multi-channel)

Wave D adds production-grade billing + reputation + a multi-channel orchestrator that interleaves email and call steps.

**What's live:**
- **Spend cap + Stripe metered overage**
  - billing-service `MeterName` extended with `cold_email_sends`; `STRIPE_METER_COLD_EMAIL_SENDS` env wires the price into Checkout + `ensureMeteredItems` + `reportUsage`
  - `services/notification-service/src/lib/coldEmailBilling.ts` — calls `POST /internal/spend-cap/check` per send (default 1¢ per send via `COLD_EMAIL_COST_CENTS`); reports usage with `hourBucket` dedupe per UTC hour
  - `coldSendWorker` + `coldSendAdhoc` (outreach helper) both run the spend-cap reservation BEFORE Resend dispatch — on cap violation the send is `SKIPPED` with `skipReason='spend_cap:daily|monthly'` and the parent sequence is `PAUSED`
- **Google Postmaster Tools reputation roll-up**
  - `services/notification-service/src/lib/postmaster.ts` — service-account JWT (RS256, no extra deps) → daily traffic stats per pool domain
  - Daily `coldWarmupWorker` now writes `ColdEmailDomainReputation` rows AND auto-acts:
    - `spamRate > 0.003` OR `domainReputation='BAD'` → `COOLDOWN` 24h, `consecutiveBadDays++`, score −25
    - `ipReputation='LOW'` OR DKIM/DMARC < 95% → daily cap halved (min 20)
    - clean day → `consecutiveBadDays=0`, score +1 (cap 100)
  - `GOOGLE_POSTMASTER_SERVICE_ACCOUNT` is optional — when unset, falls back to webhook-driven scoring only
- **Multi-channel outreach** (`OutreachSequence`, `OutreachStep`, `OutreachRecipient`)
  - Step kinds: `EMAIL`, `CALL`, `WAIT`
  - `outreachOrchestratorWorker` ticks every 60s, picks `OutreachRecipient WHERE status=ACTIVE AND nextActionAt<=now()`, dispatches the current step, advances `currentStep` + `nextActionAt`
  - EMAIL steps go through `coldSendAdhoc` — same render + lint + spend cap + Resend pipeline as cold sequences, just without ColdRecipient state machine. Uses placeholder shadow ColdSequence rows so existing webhook + tracking + suppression queries work unchanged.
  - CALL steps POST `http://calling-service/internal/outreach-call` (calling-service implements that endpoint independently — out of scope for notification-service). Each step carries its own Vapi prompt + max-duration override.
  - WAIT steps just bump `nextActionAt`.
  - Tenant routes at `/api/outreach/sequences/*` (CRUD, recipients, launch, pause, resume).
- **Cross-channel stop signals**
  - Cold-reply worker now also flips matching `OutreachRecipient` to `REPLIED`/`UNSUBSCRIBED` when `outreachSeq.stopOnReply=true` — so an email reply stops the call leg too.
  - Internal endpoint `POST /internal/outreach/call-result` (calling-service → notification-service) — `disposition='BOOKED'` flips recipient to `BOOKED` + increments `totalBooked`; `'NOT_INTERESTED'` flips to `STOPPED`. NOT exposed via gateway.

**New env / secrets:**
- `STRIPE_METER_COLD_EMAIL_SENDS` — Stripe price ID for the metered overage line item
- `COLD_EMAIL_COST_CENTS` — per-send cost reserved against spend cap (default 1)
- `GOOGLE_POSTMASTER_SERVICE_ACCOUNT` — service account JSON (single string), allow-listed in notification-service config
- `COLD_EMAIL_SPAM_RATE_PAUSE_THRESHOLD` — auto-cooldown threshold (default 0.003)

**Calling-service contract (Wave D dependency for CALL steps):**
- `POST http://calling-service:4004/internal/outreach-call` — body `{organizationId, phone, prompt, maxDurationSec, vars, source}`. Returns `{callLogId}`. Implementation owned by calling-service AGENT.
- Calling-service should POST back to `http://notification-service:4008/internal/outreach/call-result` when the call completes with the disposition.

## Cold Email — Wave E (final pieces)

**What's live:**
- **Per-tenant domain ownership** — `ColdEmailDomain.organizationId` (nullable: null = platform pool, set = tenant-owned). Allocator prefers tenant-owned for that org and falls back to shared pool.
- **Tenant domain routes** — `/api/cold-email/domains/*` and `/api/cold-email/senders/*` (org-scoped CRUD; tenant JWT). Same Resend create/verify flow as the admin path, just scoped.
- **CSV recipient import** — `POST /api/cold-email/sequences/:id/recipients/import` (multipart). Accepts `email` column + arbitrary extra columns merged into `vars`. Suppression-scrubbed on insert; capped at 10k rows.
- **Microsoft SNDS** — `services/notification-service/src/lib/snds.ts` pulls per-IP reputation from `sendersupport.olc.protection.outlook.com/snds/data.aspx`; warmup worker halves caps when worst filter result is RED or trap hits > 0.
- **calling-service `/internal/outreach-call`** — wraps `VapiService.initiateCall`, finds-or-creates a Lead stub so `CallLog` FK is satisfied, stamps `__outreach_recipient__:<id>` into `CallLog.summary` so the Vapi webhook handler can POST disposition back to `notification-service /internal/outreach/call-result`. Heuristic disposition detection (BOOKED/NOT_INTERESTED/NO_ANSWER/OTHER) from transcript + summary.
- **Frontend tenant UI** under `/cold-email/*` and `/outreach/*`:
  - `/cold-email` — sequences overview + domain count + reply count
  - `/cold-email/domains` — list, register, DNS verification UI, sender mailbox add (`DomainActions` client component)
  - `/cold-email/sequences/[id]` — steps editor (with live spam-lint preview), recipients adder, replies inbox with classification badges
  - `/outreach` — multi-channel sequences list + builder with EMAIL/CALL/WAIT step types
  - All Server Actions in `frontend/src/app/actions/cold-email.ts` + `outreach.ts`
- Sidebar links added in [components/sidebar.tsx](frontend/src/components/sidebar.tsx) under Outbound section.

**New env / secret:**
- `MICROSOFT_SNDS_KEY` — optional; when unset SNDS pull is no-op.

**Migration:** `20260503150000_cold_email_wave_e` — adds `ColdEmailDomain.organizationId` nullable + index. Existing rows stay null = platform pool (no-op for current data).

The cold-email + outreach feature is now end-to-end: tenant onboards, registers a domain, verifies DNS, adds senders, builds a sequence, imports CSV, launches; AI personalizes openers, linter blocks bad templates, sends fire on schedule with tracking, replies are classified into CRM, multi-channel orchestrator interleaves calls, billing meters per-send to Stripe, and Postmaster + SNDS auto-defend the pool against burn.

## Cold Calling Intelligence — Wave F1 (live, pre-call intel)

Wave F1 makes the AI cold-caller dramatically more effective by adding **lead enrichment, AI scoring, intent signals, best-time-to-call prediction, and dynamic per-lead prompts**.

**What's live:**
- **Lead enrichment** (`services/lead-service/src/services/enrichment.ts`) — best-effort website meta scrape (title, description, og:image, keywords) with 8s timeout + 250 KB cap; review summary parsed from notes; coarse industry inference from notes + scraped meta. No paid APIs, no LinkedIn scraping.
- **Gemini lead scorer** (`services/lead-service/src/services/leadScorer.ts`) — assigns `Lead.score` 0..100 + 1-sentence reason from enrichment + recent intent. Falls back to a heuristic (rating + reviews + intent weights) when Gemini is unavailable.
- **Best-time-to-call predictor** (`services/lead-service/src/services/bestTimePredictor.ts`) — learns per-(org, industry, state) from the last 90 days of `CallLog` (answered = `COMPLETED AND duration > 30`). Returns `(hour, dow)` to dial. Falls back to Tue 10am when there's no history.
- **Auto-enrichment on Places ingest** — every lead created via `/internal/scrape` is enriched + scored + best-time-stamped fire-and-forget after creation. The scrape response is not blocked.
- **Tenant routes** (`services/lead-service/src/routes/leadIntel.ts`) mounted under `/api/leads`:
  - `POST /api/leads/:id/enrich` — re-run enrichment + score (manual)
  - `GET  /api/leads/:id/intel` — current enrichment + score + best time
  - `POST /api/leads/:id/intent` — push an intent event (`WEBSITE_VISIT`, `EMAIL_OPEN`, `EMAIL_CLICK`, `FORM_FILL`, `CHECKOUT_ABANDONED`, `PRICING_VIEW`, `CUSTOM`); bumps score immediately
  - `GET  /api/leads/:id/intent` — recent intent events
- **Schema additions** (migration `20260503160000_call_intel_wave_f1`):
  - `Lead.enrichmentJson`, `enrichedAt`, `score`, `scoreReason`, `scoredAt`, `bestCallHourLocal`, `bestCallDow`, `industry`
  - New `LeadIntentEvent` table + `LeadIntentKind` enum
  - Indexes on `Lead(score DESC)` + `(organizationId, score DESC)` for the dial-ordering query
- **Campaign launcher** sorts leads `ORDER BY score DESC NULLS LAST, createdAt ASC` so high-score warm leads dial first.
- **Campaign worker** ([services/campaign-service/src/workers/campaignWorker.ts](services/campaign-service/src/workers/campaignWorker.ts)):
  - Defers a call when local time is > 4 hours from the predicted best bucket — pushes to `nextCallAt` and re-enqueues
  - Prepends enrichment context (industry, review summary, website tagline) to the org's `aiSystemPrompt` so each call gets a per-lead dynamic prompt without changing Vapi assistant config

**No new secrets** — reuses `GEMINI_API_KEY` already on lead-service.

**Outcome lift expected:** dial-ordering by score (+30% qualified rate), best-time deferral (+50% pickup), dynamic prompt (+20% conversation length).

**Wave F1 does NOT include yet:**
- Per-prompt A/B testing + auto-winner promotion — Wave F4
- pgvector transcript search + RAG — Wave F4
- Local-presence number rotation by area code — Wave F4
- Auto-coaching weekly digest — Wave F5

## Cold Calling Intelligence — Wave F2 (live, Vapi tool-use mid-call)

Wave F2 turns the AI from a script-reader into a transactional agent that can book meetings, quote real prices, send follow-up emails, escalate to a human, and capture facts — all DURING the live call via Vapi server-tools.

**What's live:**
- **6 server-tools** registered into the assistant config at `createCall` time and dispatched from the Vapi webhook:
  - `check_calendar_availability(date?)` → returns up to 8 open slots from `AvailabilityRule` minus existing `CalendarBooking`s
  - `book_meeting(startIso, name?, email?, notes?)` → writes `CalendarBooking` + creates a CRM `Task` + `Deal` in QUALIFIED stage; verifies the slot is still open
  - `lookup_pricing(query?, sku?)` → fuzzy match against `PricingItem` (sku/name/tags); never lets the AI hallucinate a price
  - `send_followup_email(template, recipientEmail?)` → POSTs notification-service `/internal/send-email` mid-call
  - `escalate_to_human(reason?)` → returns the highest-priority active `EscalationRoute` whose schedule covers now; Vapi handles the actual warm-transfer
  - `log_fact(field, value)` → captures email (writes to Contact) or any other field (writes a CRM Note typed CALL)
- **Tool dispatch** in [services/calling-service/src/routes/webhook.ts](services/calling-service/src/routes/webhook.ts) — handles both `function-call` and `tool-calls` event shapes Vapi may send; returns `{result}` or `{results:[{toolCallId,result}]}` as appropriate
- **CallToolEvent** logs every invocation (args, result, durationMs, error) for analytics + debugging
- **6 new tables** (migration `20260503170000_call_intel_wave_f2`):
  - `AvailabilityRule` — per-org weekly schedule (weekday + start/end + slot length + min lead time + timezone)
  - `CalendarBooking` — slots booked mid-call; cross-linked to Lead/Contact/Task/Deal/CallLog
  - `PricingItem` — SKU + name + price + tags catalog the AI quotes from
  - `EscalationRoute` — warm-transfer destinations with optional schedule + priority ordering
  - `CallToolEvent` — per-invocation analytics
- **Tenant routes** at `/api/call-config/{availability,pricing,escalation,bookings,tool-events}` — full CRUD on the first three; read-only on bookings + tool-events
- **Frontend** at `/call-config` (sidebar: "AI Call Tools") — single page with three editable sections + recent bookings table + recent tool-event audit log
- Sidebar link under Outbound section.

**Vapi server URL:** point your Vapi assistant's `serverUrl` (or per-call `assistant.serverUrl`) to `https://<gateway>/api/vapi/webhook` — the same endpoint that already handles end-of-call. The router branches on event `type` so tool-calls and lifecycle events share one path.

**Outcome lift expected:** book rate from successful conversations +40% (AI can actually close a meeting on the call), reduced "let me get back to you" by ~80% via real pricing + calendar, escalation captures the high-intent prospects before they hang up.

**Wave F2 does NOT include yet:**
- Real calendar provider sync (Google/Outlook) — bookings are internal-only for now → **shipped in F3**
- Per-prompt A/B testing + auto-winner promotion — **shipped in F3**

## Cold Calling Intelligence — Wave F3 (live, prompt A/B + real calendars)

Wave F3 turns prompt-tuning from guesswork into a self-optimising system and replaces internal-only bookings with real Google Calendar / Outlook events.

**What's live:**
- **Prompt A/B testing** (`PromptVariant`, `PromptTrial`) — bucket = `(industry, persona)`. Resolver in [services/calling-service/src/services/promptResolver.ts](services/calling-service/src/services/promptResolver.ts) picks a variant per call: weighted random when any variant has weight > 0, else Thompson sampling on `Beta(qualified+1, trials-qualified+1)` for natural exploration. Resolution order: exact `(industry, persona)` → industry-only → org default → legacy `Organization.aiSystemPrompt`.
- **Per-(industry, persona) overrides** — same model, just different bucket scoping. Lead's `industry` (from F1 enrichment) drives selection; persona is reserved for future tenant tagging.
- **Outcome attribution** — every assignment writes a `PromptTrial` keyed on `vapiCallId`. Mid-call `book_meeting` flips trial to `BOOKED` instantly; end-of-call webhook heuristically classifies `BOOKED | QUALIFIED | CONNECTED | REJECTED | NO_ANSWER | ERROR` from transcript+summary. Idempotent — won't overwrite a non-PENDING outcome. Variant counters (`trials`, `connected`, `qualified`, `booked`) are denormalised for fast resolver + UI.
- **Auto-winner promotion** ([services/campaign-service/src/workers/promptPromotionWorker.ts](services/campaign-service/src/workers/promptPromotionWorker.ts)) — hourly cron `7 * * * *`. For each bucket with ≥2 ACTIVE variants: leader needs `trials >= PROMPT_PROMOTION_MIN_TRIALS` (default 50) AND `(leader_rate - runner_rate)/runner_rate >= PROMPT_PROMOTION_MIN_LIFT` (default 0.15) → leader → `WINNER`, all siblings → `LOSER`. Reversible: tenant can re-activate any LOSER.
- **Google Calendar + Outlook sync** ([services/calling-service/src/services/calendarSync.ts](services/calling-service/src/services/calendarSync.ts)) — zero-SDK REST adapters. Lazy refresh-token flow (401 → refresh → retry once). `listBusyForOrg` (Google `freeBusy` + Microsoft Graph `calendarView`) feeds `check_calendar_availability` so the AI never offers slots the rep is already busy. `syncBookingToProvider` creates a real event with the prospect as attendee after `book_meeting` writes the local row; failures stamp `CalendarBooking.syncStatus=ERROR` so the rep can retry without losing the booking.
- **OAuth flow** — `POST /api/call-config/calendar/connect` returns the provider authorize URL with HMAC-signed `state` (10-min TTL). Public callback at `/api/calendar-oauth/callback` (no tenant JWT — state validated by calling-service) upserts the `CalendarConnection` and redirects back to `/call-config?calendar=connected`.
- **Tenant routes** under `/api/call-config/`:
  - `prompts` — full CRUD on PromptVariant + `:id/trials` for per-call audit
  - `calendar/connections` — list + DELETE
  - `calendar/connect` — start OAuth (returns authorizeUrl)
- **Frontend** ([frontend/src/app/(dashboard)/call-config/](frontend/src/app/(dashboard)/call-config/)) — added `PromptLabTab` (bucket-grouped variant editor with status + counters + win-rate per variant) and `CalendarConnectionsTab` (Connect Google/Outlook + status + disconnect).

**New secrets:**
- `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`
- `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`
- `PUBLIC_GATEWAY_URL` (or fallback to existing `APP_URL`) — used to build the OAuth redirect URI

**New env knobs (campaign-service):**
- `PROMPT_PROMOTION_MIN_TRIALS` (default 50)
- `PROMPT_PROMOTION_MIN_LIFT` (default 0.15)

**Backward compatible:** Tenants without variants behave exactly like F2 (resolver falls back to `Organization.aiSystemPrompt`). Tenants without a connected calendar get the F2 internal-only behavior.

**Outcome lift expected:** prompt A/B + auto-promotion drives a continuous +5–15% qualified-rate compounding gain as variants accumulate trials. Real calendar sync removes ~100% of double-booked slot offers.

**Run-book:** `docs/ops/CALL_INTEL_WAVE_F3.md`

**Wave F3 does NOT include yet:**
- pgvector transcript search + RAG — **shipped in F4**
- Local-presence number rotation by area code — **shipped in F4**

## Cold Calling Intelligence — Wave F4 (live, transcript RAG + local presence)

Wave F4 turns the call corpus into searchable institutional knowledge and lifts pickup rates by matching caller-ID area code to the prospect.

**What's live:**
- **pgvector transcript embeddings** ([services/calling-service/src/services/transcriptRag.ts](services/calling-service/src/services/transcriptRag.ts)) — every completed call with a transcript fires `indexCallTranscript(callLogId)` from the Vapi webhook (fire-and-forget). Pipeline: chunk transcript at 1200 chars (200 overlap, capped 25 chunks/call) → embed each with Gemini `text-embedding-004` (768-dim) → INSERT into `CallEmbedding` via `$executeRawUnsafe` (Prisma can't write `vector` columns). Outcome bucket (`WON`/`LOST`/`OPEN`/`UNKNOWN`) derived ONCE at index time from `Lead.contact.deals[0].stage` or `Lead.status` — keeps retrieval index-only. Re-running on the same callLogId wipes prior chunks (idempotent).
- **`find_similar_calls(query, outcome?)` mid-call tool** — registered into `VAPI_TOOLS`; embeds the query, runs cosine KNN (`<=>`) filtered by org + outcome bucket, returns top-5 chunk snippets. Use it in your prompt for objection handling: "When the prospect raises an unfamiliar objection, call `find_similar_calls({query, outcome:'WON'})` and paraphrase from the snippets."
- **Tenant transcript search** — `GET /api/call-config/transcript-search?q=...&outcome=WON&k=10` — same retrieval helper, exposed for browser use; `POST /api/call-config/transcript-search/reindex/:callLogId` re-runs indexing after a deal stage flip.
- **Local-presence area-code rotation** — new `LocalPresenceNumber` model (per-org pool of dedicated Vapi numbers tagged by NPA). `resolveOutboundNumberId` in [services/calling-service/src/services/vapi.ts](services/calling-service/src/services/vapi.ts) now tries: (1) ACTIVE `LocalPresenceNumber` matching the lead's area code (round-robin via `lastUsedAt`) → (2) primary `OrgVapiNumber` → (3) shared trial pool. Per-call `lastUsedAt` + `callsLast30d` bumps inform rotation/spam-pause decisions.
- **Tenant routes** under `/api/call-config/`:
  - `local-presence` — full CRUD (attach Vapi phone-number IDs by area code; activate/pause/release)
  - `transcript-search` + `transcript-search/reindex/:callLogId`
- **Frontend** — added `LocalPresenceTab` (attach/pause/remove + per-row 30d call counts) and `TranscriptSearch` (query box + outcome filter + ranked results with cosine distance).

**New schema** (migration `20260503190000_call_intel_wave_f4`):
- `CREATE EXTENSION IF NOT EXISTS vector` (requires pgvector-enabled Postgres image; use `pgvector/pgvector:pg16` for local dev)
- `LocalPresenceNumber` + `LocalPresenceStatus` enum
- `CallEmbedding` + `CallOutcomeBucket` enum (Prisma-managed columns) + raw `embedding vector(768)` + ivfflat cosine index `lists=50`

**New secret on calling-service:** `GEMINI_API_KEY` (added to `ALLOWED_SECRETS`; same key already used by lead-service + notification-service).

**New dependency:** `@google/generative-ai` added to `services/calling-service/package.json`.

**Backward compatible:** Tenants without local-presence numbers behave exactly like F3 (resolver skips straight to primary). Calls placed before F4 don't have embeddings; admins can backfill via the `reindex` endpoint per-call or write a one-shot script over `CallLog WHERE transcript IS NOT NULL`.

**Cost notes:** Gemini text-embedding-004 ≈ $0.00025/call (25 chunks × $0.00001). pgvector ivfflat with `lists=50` is sized for ~50k embeddings; rebuild with `lists ≈ sqrt(N)` once the corpus grows past that.

**Outcome lift expected:** local-presence pickup rates +25–60% (industry-standard for area-code matching). RAG-driven objection handling reduces "I'll have someone follow up" by ~30% on calls that raise unfamiliar objections.

**Run-book:** `docs/ops/CALL_INTEL_WAVE_F4.md`

**Wave F4 does NOT include yet:**
- Auto-coaching weekly digest — **shipped in F5**

## Cold Calling Intelligence — Wave F5 (live, auto-coaching weekly digest)

Wave F5 closes the loop: every Monday, each rep gets a Gemini-generated coaching digest comparing their week against the org's top-quartile reps, with concrete behavioral action items grounded in real transcript snippets.

**What's live:**
- **Coaching analyzer** ([services/campaign-service/src/services/coachingAnalyzer.ts](services/campaign-service/src/services/coachingAnalyzer.ts)) — per-(org, user, weekStart): rolls up `callsTotal/connected/qualified/booked/avgDuration` from `CallLog → Lead.assignedToId`, computes org benchmarks (`orgQualifiedRate` + `topQuartileRate` from per-rep aggregation with ≥5 calls), samples up to 8 transcripts (4 wins + 3 losses + 1 other, capped 2500 chars each), hands them to `gemini-2.5-flash-lite` with structured-JSON output, persists `CoachingDigest` + `CoachingInsight` rows. Skips reps with `callsTotal < COACHING_MIN_CALLS` (default 10) → `SKIPPED` (won't email noise). Idempotent — upserts on `(org, user, weekStart)`.
- **Weekly worker** ([services/campaign-service/src/workers/coachingDigestWorker.ts](services/campaign-service/src/workers/coachingDigestWorker.ts)) — cron `0 13 * * 1` (Mon 13:00 UTC). For each `TRIAL`/`ACTIVE` org: generates one digest per User who owned ≥1 call last week, plus one org-wide digest (userId=null) for the admin. Emails each `READY` digest via notification-service template `weeklyCoaching` and flips to `EMAILED`. Won't double-send (skips if `emailedAt > weekStartUtc`).
- **Insight kinds**: `STRENGTH | WEAKNESS | ACTION_ITEM | COMPARISON`. Always at least one ACTION_ITEM. Optional evidence array with `{callLogId, snippet}` so reps can click through to the source call. Prompt explicitly forbids invented quotes.
- **Email template** ([services/notification-service/src/emails/weeklyCoaching.ts](services/notification-service/src/emails/weeklyCoaching.ts)) — hero with headline, 4-stat grid (Calls/Connected/Qualified/Booked), benchmark line (rep vs org vs top-quartile), insight cards left-border-coloured by kind. Registered as template key `weeklyCoaching` in notification-service's send.ts router.
- **Tenant routes** under `/api/coaching/`:
  - `digests` — list (admin sees all, non-admin sees own + org-wide)
  - `digests/:id` — full digest + insights (org-scoped + visibility check)
  - `generate` — on-demand regen (admin can target any user; non-admin gets self)
- **Frontend** at `/coaching` (list) + `/coaching/[id]` (detail with insight cards + evidence snippets) + a "Generate now" button for org-wide preview before the Monday cron.

**New schema** (migration `20260503200000_call_intel_wave_f5`): `CoachingDigest`, `CoachingInsight`, `CoachingDigestStatus` enum (`PENDING | READY | EMAILED | FAILED | SKIPPED`), `CoachingInsightKind` enum.

**New dep**: `@google/generative-ai` added to `services/campaign-service/package.json`.

**New env knob**: `COACHING_MIN_CALLS` (default 10) on campaign-service.

**Backward compatible:** Pure additive — no changes to existing call/campaign flows. Reps with too little volume just get `SKIPPED` rows (no email).

**Cost notes:** Per digest ≈ $0.005 in Gemini tokens (8 transcripts × ~2500 chars ≈ 20k input + 1k output). Org with 10 reps ≈ $0.05/week.

**Outcome lift expected:** Compounding — once reps see "you said X 14 times last week, your top performers say Y", behavioral correction is self-driven. The grounded transcript evidence cuts through the "AI doesn't know my market" objection that kills generic coaching.

**Run-book:** `docs/ops/CALL_INTEL_WAVE_F5.md`

**The full cold-calling intelligence stack (F1→F5) is now end-to-end:**
- F1: pre-call enrichment + scoring + best-time-to-call
- F2: mid-call Vapi tools (calendar, pricing, email, escalate, log_fact)
- F3: prompt A/B testing + per-(industry, persona) overrides + Google Calendar / Outlook sync
- F4: pgvector transcript RAG + `find_similar_calls` mid-call tool + local-presence area-code rotation
- F5: weekly auto-coaching digests with Gemini-generated, transcript-grounded action items

## GoHighLevel Integration — Wave G1 (live, bidirectional sync)

Wave G1 ships the first marketplace integration: every GHL agency/sub-account can now install Callora as a native marketplace app and get bidirectional contact sync + automatic call-result push-back + GHL calendar booking from mid-call AI.

**What's live:**
- **OAuth install flow** ([services/crm-service/src/services/ghlClient.ts](services/crm-service/src/services/ghlClient.ts)) — `POST /api/ghl/connect` returns the GHL chooselocation URL with HMAC-signed `state`; public callback at `/api/ghl-oauth/callback` (no tenant JWT) swaps the code for tokens and persists a `GhlConnection` keyed unique-per-org. Lazy refresh-token flow (401 → refresh → retry); failures flip status to `ERROR` surfaced in UI.
- **Inbound contact sync** — public webhook at `/api/ghl-webhook` (raw body, HMAC SHA-256 signature against `GHL_WEBHOOK_SECRET`) handles `ContactCreate`/`ContactUpdate`. `ingestGhlContact()` upserts on `(organizationId, ghlContactId)` with phone-fallback merge for existing rows. Skips contacts without phone (Callora is phone-first). Logs to `GhlSyncEvent` for full audit.
- **Outbound call-summary push** — calling-service end-of-call webhook fires `crm-service /internal/ghl/push/call-log`. `pushCallLogNote()` posts a Markdown note (status, duration, summary, truncated transcript) to the GHL contact AND lazy-creates + bumps a "Callora Status" custom field with the lead's status. Idempotent via `GhlSyncEvent` dedupe.
- **Outbound booking push** — `book_meeting` mid-call tool fires `crm-service /internal/ghl/push/booking`. `pushBooking()` creates a real GHL calendar appointment (POST `/calendars/events/appointments`) with the prospect attached; stamps `CalendarBooking.externalProvider="GHL"` + `externalEventId`. No-ops when no `defaultCalendarId` set.
- **Tenant routes** under `/api/ghl/`:
  - `connection` — GET (status), PATCH (toggle sync directions + default calendar), DELETE (disconnect)
  - `connect` — start OAuth (returns authorize URL)
  - `calendars` — list available GHL calendars for the chooser
  - `sync-events` — recent audit log (last 100)
  - `sync/contacts/:ghlId` — manual ingest for debug/recovery
- **Frontend** at `/integrations/ghl` — connection card with status badge, per-direction toggles, default-calendar picker, recent sync activity table; sidebar gets a new "Integrations" section.

**New schema** (migration `20260503210000_ghl_wave_g1`): `GhlConnection` + `GhlSyncEvent` + `GhlConnectionStatus` enum + `Contact.ghlContactId` (nullable, unique-per-org).

**New secrets** (platform-level, `docs/ops/SECRETS.md` flow):
- `GHL_CLIENT_ID`, `GHL_CLIENT_SECRET` — from GHL Marketplace Developer Portal
- `GHL_WEBHOOK_SECRET` — webhook signing secret from the same place

**Backward compatible:** Tenants without a GHL install see no behavior change. All push functions early-exit when no ACTIVE `GhlConnection` exists.

**Distribution:** Once `GHL_CLIENT_ID/SECRET/WEBHOOK_SECRET` are set in production and the marketplace listing is approved, agencies install Callora via marketplace.gohighlevel.com → OAuth flow brings them straight into `/integrations/ghl?connected=1`.

**Run-book:** `docs/ops/GHL_WAVE_G1.md`

**Wave G1 does NOT include yet (all shipped in G2):**
- Custom GHL Workflow action — **shipped in G2**
- Inbound SMS/email reply ingestion → OutreachRecipient.REPLIED — **shipped in G2**
- Bidirectional Opportunity ↔ Deal stage sync — **shipped in G2**
- Pipeline + stage mapping editor — **shipped in G2**

## GoHighLevel Integration — Wave G2 (live, workflow + replies + opportunity sync)

Wave G2 closes the GHL loop with four major additions: agencies can trigger Callora calls from any GHL Workflow, inbound SMS/email replies in GHL stop parallel call legs in Callora's outreach state machine, deal stage changes mirror in both directions, and tenants can map their pipeline + stages from the UI.

**What's live:**
- **Workflow custom action** — public endpoint `POST /api/ghl-workflow/trigger-call` (HMAC-signed body via `GHL_WEBHOOK_SECRET`). Resolves `locationId → orgId`, ingests the GHL contact, find-or-creates a Callora `Lead` under the agency-chosen campaign (or auto-created `__ghl_workflow__` campaign), and POSTs to `campaign-service /internal/enqueue-call` to enqueue the BullMQ `processCampaignCalls` job. Logs to `GhlSyncEvent` with `eventType=workflow.trigger-call`.
- **Inbound reply propagation** ([services/crm-service/src/services/ghlSync.ts](services/crm-service/src/services/ghlSync.ts) `handleInboundMessage`) — webhook handles `InboundMessage`/`message.inbound` events. Looks up the Callora Contact by GHL id, finds matching `OutreachRecipient` rows where `status IN (ACTIVE, PENDING) AND sequence.stopOnReply = true`, bulk-updates them to `REPLIED`. Stops both EMAIL and CALL legs of the Wave D multi-channel orchestrator immediately.
- **Opportunity ↔ Deal bidirectional sync**:
  - **IN** — `OpportunityCreate`/`Update`/`StageUpdate` webhook → `ingestGhlOpportunity()` upserts a Deal keyed on `ghlOpportunityId`, falls back to `(contactId, no GHL link)` so manually-created opps bind to existing Deals. Maps GHL stage id → Callora stage via `reverseStageMap`.
  - **OUT** — `PATCH /api/deals/:id` fires `pushDeal()` after any update. Creates a GHL Opportunity if `ghlOpportunityId` is null; otherwise PUT-updates it. Maps `WON`/`LOST` to GHL `status=won|lost`. No-ops cleanly without a `defaultPipelineId` or a `stageMap` entry.
- **Schema additions** (migration `20260503220000_ghl_wave_g2`): `Deal.ghlOpportunityId` + `ghlPipelineId` + `ghlPipelineStageId` (all nullable + indexed). No new tables — `fieldMapJson` on `GhlConnection` carries `defaultPipelineId`, `stageMap`, `reverseStageMap`, and `contactFields`.
- **Tenant routes** under `/api/ghl/`:
  - `pipelines` — list GHL pipelines + stages
  - `custom-fields` — list GHL contact custom fields (for future per-field mapping)
  - `field-map` PUT — save the mapping (merges with existing keys like `defaultCalendarId` from G1)
- **Frontend** — [PipelineMapEditor.tsx](frontend/src/app/(dashboard)/integrations/ghl/PipelineMapEditor.tsx) added to `/integrations/ghl`: pipeline picker + per-Callora-stage GHL stage select. Persists both forward and reverse maps in one save.

**Backward compatible:** Tenants on G1 only see no behavior change — opportunity sync no-ops without a pipeline mapping; reply propagation no-ops without InboundMessage events subscribed.

**Marketplace setup additions:** Subscribe to `OpportunityCreate`/`OpportunityUpdate`/`OpportunityStageUpdate`/`InboundMessage` webhook events. Add a custom workflow webhook action with POST URL `https://<gateway>/api/ghl-workflow/trigger-call` and optional `campaignId` custom-data field.

**Run-book:** `docs/ops/GHL_WAVE_G2.md`

**Wave G2 does NOT include yet (all shipped in G3):**
- Per-custom-field mapping — **shipped in G3**
- Note push — **shipped in G3**
- Bulk historical import — **shipped in G3**
- Native iframe embed — **shipped in G3**

## GoHighLevel Integration — Wave G3 (live, integration is feature-complete)

Wave G3 finishes the GHL integration with the four remaining items agencies need before production: per-custom-field push, Note push, bulk historical contact import, and a native iframe menu link inside GHL's sidebar.

**What's live:**
- **Per-custom-field push** ([services/crm-service/src/services/ghlSync.ts](services/crm-service/src/services/ghlSync.ts) `pushContactCustomFields`) — `fieldMapJson.contactFields` shape `{ <ghlFieldId>: <calloraKey> }`. Supported keys: `lead.score`, `lead.scoreReason`, `lead.industry`, `lead.bestCallTime` (formatted "Tue 10:00"), `contact.tags`. Fired opportunistically after every `pushCallLogNote` (so post-call score updates land alongside the call note) plus on demand via `POST /api/ghl/sync/custom-fields/:contactId`. No-ops cleanly when map is empty or values are null.
- **Note push** — `POST /api/notes` now dynamically imports + fires `pushNote()` after creating the row. Posts to GHL contact notes with `[<TYPE>]` prefix (CALL/EMAIL/STATUS_CHANGE etc.). Resolves the GHL contact via either `note.contact.ghlContactId` or `note.lead.contact.ghlContactId`. Idempotent via `GhlSyncEvent` dedupe on `(internalId, eventType=note.upsert)`.
- **Bulk historical contact import** ([services/crm-service/src/services/ghlSync.ts](services/crm-service/src/services/ghlSync.ts) `bulkImportContacts`) — paginated `/contacts/?locationId=...&limit=100` with `startAfter` cursor follow-through. Throttled to ~5 req/sec (200ms between pages) staying well under GHL's 100 req/10s per-location ceiling. `maxPages` cap (default 20 = 2000 contacts/run); UI exposes a "Continue" button when the cursor isn't drained so 50k bases work in batches without blowing the gateway timeout. Each row runs through the standard `ingestGhlContact` (upsert on `(org, ghlContactId)` with phone-fallback merge). Summary written as `eventType=contacts.bulk-import`.
- **Native GHL iframe embed** at `/embed/ghl?locationId=...&token=...`. Read-only by design (no NextAuth in iframe): org name, sync error count for last 24h (red badge), recent 10 calls, next 10 upcoming bookings, footer link to open Callora in a new tab. Public crm-service resolver at `GET /api/ghl-embed/resolve` returns the data; optionally validates `token = HMAC_SHA256(locationId, GHL_EMBED_SECRET)` when the secret is set.
- **Tenant routes** added under `/api/ghl/`:
  - `bulk-import` POST — paginated import (returns running summary + nextCursor)
  - `sync/custom-fields/:contactId` POST — manual single-contact push
- **Frontend additions** at `/integrations/ghl`:
  - `CustomFieldMapEditor.tsx` — table of GHL custom fields × Callora-key dropdown
  - `BulkImportPanel.tsx` — "Import (first 2000)" + "Continue" + per-run summary
- **GHL marketplace setup** for the menu link: Developer Portal → Custom Menu Links → Title "Callora", URL `https://<frontend>/embed/ghl`, pass `locationId` (and `token` when signed). Agencies see a "Callora" entry in the GHL sidebar that renders the read-only dashboard inline.

**No new schema** — entirely additive on top of G1/G2.

**New optional secret**: `GHL_EMBED_SECRET` (for signed embed-resolve tokens; resolver falls back to locationId-only when unset).

**Backward compatible:** Tenants on G1/G2 only see zero behavior change. Custom-field push no-ops without a mapping; note push no-ops without a connection; bulk import is opt-in.

**Run-book:** `docs/ops/GHL_WAVE_G3.md`

**The GHL integration is now feature-complete (G1→G3):**
- G1: OAuth + contact sync + call-log/booking push + connection UI
- G2: Workflow custom action + inbound reply propagation + Opportunity↔Deal sync + pipeline mapping
- G3: Custom-field push + Note push + bulk historical import + native GHL iframe menu link

Marketplace submission checklist (in `docs/ops/GHL_WAVE_G3.md` §9) covers privacy policy, support email, onboarding video, pricing page, end-to-end install test, and a vouching customer.

## Cold Calling Intelligence — Wave F6 (live, real-time signals + number reputation defense)

Wave F6 closes two of the biggest silent-degradation paths in an AI cold-calling stack: the AI keeps talking past clear "no" cues, and outbound numbers get carrier-flagged as spam without the operator noticing.

**What's live:**
- **Real-time signal detector** ([services/calling-service/src/services/callSignals.ts](services/calling-service/src/services/callSignals.ts)) — pure regex pattern matcher (no Gemini at hot path; sub-100ms decisions). Vapi `transcript`/`transcript-update` events route through `handleTranscriptTurn()`. Detects:
  - **HARD_STOP** keywords (`stop_calling`, `ai_disclosure_demand`, `hostile`, `dnc_request`, `legal_threat`) → POST `https://api.vapi.ai/call/{id}/control` with `{type:"end-call"}`, upserts `DncEntry` (platform-wide), flips `Lead.status=DO_NOT_CALL` + `doNotCall=true`.
  - **OBJECTION** categories (`price`, `timing`, `incumbent_vendor`, `no_authority`, `no_need`, `stall_info_request`) → logged for F5 coaching attribution.
  - **SENTIMENT_SPIKE** (tiny lexicon scorer, no model call; rolling -0.5 threshold with 30s debounce) → logged with `action=soft_nudge`.
  - **COMPETITOR_MENTION** (Salesforce/HubSpot/Orum/Nooks/etc.) → logged for win/loss analysis.
  - **TALK_RATIO_ALERT** (post-call, parses transcript by `AI:`/`User:` lines, alerts if AI > 60% of total chars) → logged for F5 coaching.
- **Number reputation defense** ([services/calling-service/src/services/numberReputation.ts](services/calling-service/src/services/numberReputation.ts)) — daily BullMQ `reputation-scan` cron `0 4 * * *`. For each ACTIVE `LocalPresenceNumber`:
  - **External feeds**: Hiya `/v1/reputation/<E.164>` + FreeCallerRegistry `/v1/registration/status` (both stub no-op without their respective API keys; allow-listed in calling-service config). Worst score wins; flags merged.
  - **Answer-rate decay**: rolling 7-day `answered/total` per org as a proxy when no provider keys are set.
  - **Auto-quarantine**: `worstSpamScore >= NUMBER_SPAM_SCORE_QUARANTINE` (default 70) OR any flag in `[spam_likely, scam_likely, registry_flagged]` OR `dials >= MIN_DIALS_FOR_DECAY AND answerRate < NUMBER_ANSWER_RATE_QUARANTINE` (defaults 50/0.10) → `LocalPresenceNumber.status=PAUSED` + `quarantinedAt` + `quarantineReason`. Per-day reputation rows persisted in `NumberReputationCheck` for sparkline + audit.
- **Tenant routes** under `/api/call-config/`:
  - `signals` — list (filter by kind / callLogId)
  - `local-presence/:id/reputation` — number + 30-row reputation history
  - `local-presence/:id/quarantine` POST — manual pause
  - `local-presence/:id/release-quarantine` POST — unpause
- **Frontend** — `CallSignalsTable.tsx` added under "Real-time Signals" section in `/call-config`. Per-row kind badge + label + snippet + action.

**New schema** (migration `20260503230000_call_intel_wave_f6`):
- `CallSignal` + `CallSignalKind` enum
- `NumberReputationCheck`
- `LocalPresenceNumber` extended with `answerRate7d`, `cnamLabel`, `cnamRegisteredAt`, `lastReputationAt`, `reputationProvider`, `reputationFlags[]`, `quarantinedAt`, `quarantineReason`

**New env knobs** (calling-service):
- `NUMBER_SPAM_SCORE_QUARANTINE` (default 70)
- `NUMBER_ANSWER_RATE_QUARANTINE` (default 0.10)
- `NUMBER_MIN_DIALS_FOR_DECAY` (default 50)

**New optional secrets** (allow-listed in calling-service config.ts):
- `HIYA_API_KEY`
- `FREECALLERREGISTRY_API_KEY`

**Vapi config requirement**: `assistant.serverMessages` must include `"transcript"` so per-turn events stream to the webhook (otherwise F6 falls back to end-of-call detection only).

**Backward compatible:** Tenants on F5 only see no behavior change. Without provider keys, the answer-rate decay path still runs and protects the pool. Without transcript streaming enabled, only the post-call talk-ratio + objection signals fire (no live hard-stop end).

**Outcome lift expected:** Hard-stop + DNC removes the worst trust-killing complaints (legal exposure too). Answer-rate quarantine prevents 1 burned number from poisoning your overall pickup rate. Talk-ratio + objection signals feed the F5 digest with concrete behavioral data instead of just outcome counts.

**Run-book:** `docs/ops/CALL_INTEL_WAVE_F6.md`

**Wave F6 does NOT include yet (all shipped in F7/F8):**
- Shadow mode for prompt variants — **shipped in F7**
- Per-campaign cost dashboard — **shipped in F7**
- Per-call scorecard + cohort/funnel analytics — **shipped in F8**

## Cold Calling Intelligence — Wave F7 + F8 (live, F-series complete)

Two waves bundled into one migration since they share the same attribution columns on `CallLog`. F7 = shadow mode + cost dashboard. F8 = per-call scorecard + cohort funnel.

**What's live (F7):**
- **CallLog attribution stamps** — every dial via `/internal/call` stamps `campaignId` (from Lead), `promptVariantId` (from F3 resolver), `outboundAreaCode` (from lead phone). End-of-call webhook stamps `vapiCostCents` (from `event.cost`), `geminiTokensIn/Out` (from `event.costBreakdown.llm*Tokens`). Powers all downstream rollups.
- **Shadow mode runner** ([services/calling-service/src/services/promptShadow.ts](services/calling-service/src/services/promptShadow.ts)) — replays a sample of recent transcripts through a candidate `PromptVariant` via Gemini (JSON-mode) and predicts whether the alternate prompt would have changed the outcome. Persists `PromptShadowResult` rows + rolls counters into `PromptShadowRun`. ~$0.10 for a 20-call run. Lets operators de-risk a variant before promoting it ACTIVE in F3.
- **Cost rollup worker** ([services/campaign-service/src/workers/costRollupWorker.ts](services/campaign-service/src/workers/costRollupWorker.ts)) — daily cron `0 2 * * *`. Aggregates yesterday's CallLog into `CampaignCostRollup` keyed unique on (org, day, campaign, variant, areaCode). Idempotent. Heatmaps + cost-per-qualified read straight from this table.
- **Tenant routes**: `/api/call-config/shadow-runs` (CRUD); `/api/analytics-pro/cost` + `/cost/daily`.

**What's live (F8):**
- **Per-call scorecard** ([services/campaign-service/src/services/callScorecard.ts](services/campaign-service/src/services/callScorecard.ts)) — Gemini scores each completed call across 5 dimensions (pacing/interruption/objection/confirmation/follow-through) + composite 0..100 + 1-2 sentence critique. Daily worker (cron `30 3 * * *`) scores yesterday's calls + recomputes the bottom-5% threshold over trailing 30 days and flips `flaggedForReview` so the manager dashboard surfaces them.
- **Cohort funnel snapshot** ([services/campaign-service/src/workers/cohortFunnelWorker.ts](services/campaign-service/src/workers/cohortFunnelWorker.ts)) — weekly cron `0 14 * * 1` (Mondays 14:00 UTC, after F5 digest). Aggregates the prior week's CallLog → Lead → Deal funnel along (industry, areaCode, hourBucket, promptVariantId). `cohortKey` = SHA-1 of dimensions for fast filter look-ups.
- **Tenant routes**: `/api/analytics-pro/scorecards` (filter `?flagged=1`), `/scorecards/:id`, `/funnel`.

**New schema** (migration `20260503240000_call_intel_wave_f7_f8`):
- `CallLog` extended with `outboundNumberId`, `outboundAreaCode`, `campaignId`, `promptVariantId`, `vapiCostCents`, `geminiTokensIn/Out`
- `PromptShadowRun` + `PromptShadowResult` + `ShadowRunStatus`/`ShadowOutcome` enums
- `CampaignCostRollup` (unique on org × day × campaign × variant × areaCode)
- `CallScorecard` (unique on callLogId)
- `CohortFunnelSnapshot` (unique on org × weekStart × cohortKey)

**Frontend**:
- New `/analytics-pro` page (sidebar: "Insights → Analytics Pro"): 30-day spend stats card, cost rollup table, flagged-for-review queue, cohort funnel table.
- `/analytics-pro/scorecards/[id]` detail page: sub-score grid + Gemini critique + summary + transcript.
- `/call-config` adds a "Shadow Mode" panel above Prompt Lab: pick variant + sample size, run + poll for results.

**Backward compatible**: pre-F7 calls have NULL stamps and silently drop out of rollups (no data loss; just no historical attribution). All workers are idempotent and re-runnable.

**Run-book:** `docs/ops/CALL_INTEL_WAVE_F7_F8.md`

**The F-series is now feature-complete (F1→F8):**
| Wave | Theme |
|---|---|
| F1 | Pre-call enrichment + scoring + best-time-to-call |
| F2 | Mid-call Vapi tools (calendar, pricing, email, escalate, log_fact) |
| F3 | Prompt A/B + per-(industry, persona) overrides + Google/Outlook sync |
| F4 | pgvector transcript RAG + find_similar_calls + local-presence rotation |
| F5 | Weekly Gemini coaching digest grounded in real transcripts |
| F6 | Real-time signals (hard-stop / objection / sentiment) + number reputation defense |
| F7 | Shadow mode + per-(campaign × variant × area-code) cost dashboard |
| F8 | Per-call scorecard + cohort funnel snapshot |

**Next priorities are operational, not feature work**: observability (OpenTelemetry spans + Sentry + status page + Postgres backup runbook + load test), self-serve onboarding flow + sandbox mode + public docs site, multi-tenant fairness (per-tenant queue concurrency + noisy-neighbor protection + per-tenant unit-economics dashboard). After ~3 ops waves the platform is comfortable hosting 50+ self-serve paying tenants.

## Operational Hardening — Wave O1 (live, observability + backups + load baselines)

Wave O1 is the first of three planned ops waves. After O1 the platform is sleep-through-Sunday safe: errors tracked, requests correlatable, hot paths traced, status page live, backups tested, load baselines documented.

**What's live:**
- **Sentry SDK** ([shared/src/observability/sentry.ts](shared/src/observability/sentry.ts)) — `initSentry`, `captureError`, `sentryRequestHandler`, `sentryErrorHandler`. Dynamic `@sentry/node` import so the package is optional; everything no-ops cleanly without `SENTRY_DSN`. Per-request scope tags `request_id` + `path` so an error in Sentry maps back to a specific request via grep.
- **Request-id middleware** wired FIRST in every service. Reads incoming `x-request-id` (UUIDv4 fallback), echoes on response header, and `http-proxy-middleware` forwards it gateway → backend so a single id flows across the cluster.
- **One-call wiring helper** ([shared/src/observability/wire.ts](shared/src/observability/wire.ts)) `wireObservabilityFront(app, serviceName)` — mounts requestId + httpMetrics + Sentry request-handler at the front, returns a `finishObs()` callback the service calls AFTER mounting routes to attach the Sentry error handler. Wired into all 9 services + the gateway.
- **OTel custom spans** ([shared/src/observability/trace.ts](shared/src/observability/trace.ts)) `withSpan(name, attrs, fn)` for explicit instrumentation. Wired into [services/calling-service/src/services/vapiClient.ts](services/calling-service/src/services/vapiClient.ts) `createCall`. NodeSDK auto-instrumentation already covers HTTP + Express + Prisma + axios.
- **Prisma slow-query log** ([shared/src/prisma/index.ts](shared/src/prisma/index.ts)) — `$use` middleware writes a structured-JSON warn line for any operation over `PRISMA_SLOW_QUERY_MS` (default 250ms).
- **Public status page** — gateway exposes `GET /api/status` (parallel `/health` aggregation, 2.5s timeout each, 5s in-memory cache); frontend `/status` route (no auth, ISR every 10s) renders overall badge + per-service grid with latency, db status, queue status, version.
- **Postgres backup + restore** ([scripts/backup/pg_backup.sh](scripts/backup/pg_backup.sh) and [pg_restore_smoke.sh](scripts/backup/pg_restore_smoke.sh)). Daily `pg_dump --format=custom --compress=9` + optional gpg AES-256 encryption + optional S3 upload + local pruning. Weekly restore-into-throwaway-DB smoke test that runs sanity COUNT queries and exits non-zero on failure (wire to a Sentry cron monitor / PagerDuty heartbeat).
- **k6 load tests** ([scripts/loadtest/baseline.js](scripts/loadtest/baseline.js) + [dial_burst.js](scripts/loadtest/dial_burst.js)). Baseline ramps 0→50→200 VUs over ~4 min hitting `/health` + `/api/status` + `/api/stats` with documented thresholds (failures < 1%, p95 < 500ms, etc.). Dial-burst simulates a single tenant launching a 500-lead campaign.

**New env knobs** (all optional):
- `SENTRY_DSN`, `SENTRY_RELEASE`, `SENTRY_TRACES_SAMPLE_RATE`
- `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_TRACE_SAMPLE_RATE` (already supported)
- `PRISMA_SLOW_QUERY_MS` (default 250)
- `BACKUP_DIR`, `BACKUP_RETENTION_DAYS`, `BACKUP_S3_BUCKET`, `BACKUP_S3_PREFIX`, `BACKUP_ENCRYPT_PASSPHRASE`

**New deps**: `@sentry/node@^8.0.0` added to `shared/package.json` + `services/api-gateway/package.json` (services pick it up transitively via `@callora/shared`).

**Backward compatible**: every helper degrades to no-op when its env var is absent, so dev/CI keep working unchanged.

**Run-book:** `docs/ops/OPS_WAVE_O1.md` (covers smoke test, cron lines, threshold table for baseline recording).

**Next ops waves:**
- **O2** — sandbox mode + 3 template campaigns + onboarding checklist + public docs site + OpenAPI publish — **shipped**
- **O3** — Per-tenant queue concurrency, noisy-neighbor protection, per-tenant unit-economics dashboard for the operator, single-region failover plan

## Operational Hardening — Wave O2 (live, self-serve onboarding + sandbox + docs)

Wave O2 closes the onboarding gap. After O2 a tenant lands on signup, end-to-end-tests the platform without spending a dollar, and converts to live with one toggle.

**What's live:**
- **Sandbox mode** ([services/calling-service/src/services/vapi.ts](services/calling-service/src/services/vapi.ts)) — when `Organization.sandboxMode = true`: `VapiService.initiateCall` skips the Vapi createCall + spend cap reservation + Stripe metered usage; returns a synthetic `vapiCallId = sandbox_<ts>_<rand>`; schedules `simulateSandboxEndOfCall(...)` ~30s later that picks one of three sample transcripts (~33% set the lead `QUALIFIED`). Every downstream pipeline (F3 attribution, F4 RAG, F5 digest, F8 scorecard, F7 cost rollup) runs unchanged on the synthetic data. GHL push + Stripe meter usage skipped to keep agency contacts and billing clean. Default ON for new orgs.
- **3 template campaigns** seeded inline in the migration: `local-services` (dentists/plumbers), `saas-cold-outbound` (CMOs), `real-estate-investor` (cash buyers). Editable centrally via `prisma.campaignTemplate`.
- **Onboarding checklist** ([services/campaign-service/src/routes/onboarding.ts](services/campaign-service/src/routes/onboarding.ts) + [frontend/src/components/OnboardingChecklist.tsx](frontend/src/components/OnboardingChecklist.tsx)) — 7-step progress (verify_email / configure_caller / first_campaign / first_call / first_qualified / invite_team / go_live). Auto-stamps milestones at the right code paths (`obFirstCampaignAt` on template clone or campaign POST; `obFirstCallAt` in `campaignWorker` after a successful dial; `obFirstQualifiedAt` in `callCompletedWorker` when lead-service flips QUALIFIED). Inline template-picker grid when `first_campaign` step is undone. "Switch to live →" button on the `go_live` step. Hides itself once 100% complete.
- **Tenant routes** under `/api/onboarding/`:
  - `checklist` GET — progress + items + sandbox state
  - `sandbox` POST — `{ enabled }` toggle
  - `templates` GET — list active
  - `templates/:slug/clone` POST — clone into a `DRAFT` Campaign + stamp `obFirstCampaignAt`
- **Public docs site** under `docs/public/` — Mintlify-compatible markdown structure (`mint.json`, `introduction.mdx`, `quickstart.mdx`, `concepts.mdx`, `sandbox-mode.mdx`, `calling/overview.mdx`, `api/overview.mdx`). Outstanding stub pages listed in the runbook can pull from existing internal `docs/ops/CALL_INTEL_*.md`. Deploy via Mintlify cloud, self-host with `mintlify dev`, or render as MDX anywhere.
- **OpenAPI 3.1 spec** ([services/api-gateway/src/openapi.ts](services/api-gateway/src/openapi.ts)) — hand-curated, public-stable surface only (`/api/status`, `/api/auth/login`, campaigns, leads, onboarding). Internal/admin routes intentionally excluded. Served from `GET /api/openapi.json` with 5-min Cache-Control. The Mintlify config points at it for auto-generated API reference pages.

**New schema** (migration `20260504000000_ops_wave_o2`):
- `Organization` columns: `sandboxMode` (default true), `templatesSeededAt`, `obFirstCampaignAt`, `obFirstCallAt`, `obFirstQualifiedAt`, `obInvitedTeamAt`
- `CampaignTemplate` table + 3 seed rows inserted in the same migration

**Backward compatible:** existing orgs default to `sandboxMode = true` after migration. To keep them in live mode, run `UPDATE "Organization" SET "sandboxMode" = false WHERE "createdAt" < '2026-05-04';`. No code paths break — sandbox simply short-circuits Vapi and inserts synthetic data.

**Run-book:** `docs/ops/OPS_WAVE_O2.md` (covers sandbox toggle flow, milestone stamp points, template management, OpenAPI publishing, Mintlify deploy options, smoke test, failure modes).

After O1 + O2 you can confidently invite 20–50 paying tenants — they self-serve through sandbox, validate end-to-end, then flip to live without manual platform-team intervention.

## Operational Hardening — Wave O3 (live, multi-tenant fairness + operator unit economics + DR)

Wave O3 is the last of three planned ops waves. After O3 the platform supports 500+ self-serve paying tenants without noisy-neighbor crises or "wait, are we losing money on this account?" surprises.

**What's live:**
- **Per-tenant queue concurrency caps** ([services/campaign-service/src/lib/tenantConcurrency.ts](services/campaign-service/src/lib/tenantConcurrency.ts)) — Redis-backed atomic counter (one key per org, 600s TTL safety net). The `processCampaignCalls` worker calls `acquireSlot(orgId)` before processing; if the org is already at its cap (default 2 concurrent calls, override via `TenantConcurrency.callConcurrency`), the job is re-queued with 2.5–5s jittered backoff. Caps cached 30s in-process; bust on PATCH.
- **Noisy-neighbor breaker** ([services/campaign-service/src/workers/noisyNeighborWorker.ts](services/campaign-service/src/workers/noisyNeighborWorker.ts)) — cron `* * * * *`. When queue depth ≥ `NOISY_QUEUE_FLOOR` (50) AND any single org accounts for > `NOISY_SHARE_THRESHOLD` (0.50) of the tally → `TenantConcurrency.throttledUntil = now + NOISY_THROTTLE_MINUTES` (5). The acquire-slot gate then re-queues that org's jobs with 1-minute backoff for the throttle window, freeing the worker pool for everyone else. Auto-clears on expiry; operator can clear manually from `/admin/concurrency`.
- **Per-tenant gross-margin daily snapshot** ([services/campaign-service/src/workers/tenantMarginWorker.ts](services/campaign-service/src/workers/tenantMarginWorker.ts)) — cron `30 2 * * *` (after F7 cost rollup). Computes per-org revenue (subscription daily slice + qualified × `PAYG_PER_CALL_CENTS`) minus cost (Vapi cents + Gemini token cost from configurable rates + number rental + email send cost). Persisted into `TenantMarginSnapshot` (unique on org × dayUtc). Lets the operator see WHICH tenants are unprofitable BEFORE the surprise on the monthly Stripe payout.
- **Admin routes** under `/api/platform/`:
  - `unit-economics?days=14` — recent daily snapshots
  - `unit-economics/totals?days=30` — org totals ordered by margin ASC
  - `concurrency` — list per-tenant cap rows + active throttles
  - `concurrency/:orgId` PATCH — bump caps / clear throttle
- **Admin frontend**: `/admin/unit-economics` (30-day top-card + worst-margin tenant table + recent snapshots) + `/admin/concurrency` (inline editor for caps + throttle clear button). Sidebar entries added.
- **Single-region failover runbook** + drill script ([docs/ops/DR_FAILOVER.md](docs/ops/DR_FAILOVER.md) + [scripts/dr/failover_drill.sh](scripts/dr/failover_drill.sh)). Conservative target: RPO ≤ 5 min, RTO ≤ 15 min via streaming replica + `pg_promote()` + DNS flip. Drill emits a JSON report; run monthly against staging.

**New schema** (migration `20260504010000_ops_wave_o3`):
- `TenantConcurrency` (per-org slot caps + throttle bookkeeping)
- `TenantMarginSnapshot` (daily revenue / cost / margin per org, unique on org × dayUtc)

**New env knobs** (campaign-service):
- `DEFAULT_CALL_CONCURRENCY=2`
- `NOISY_SHARE_THRESHOLD=0.5`, `NOISY_QUEUE_FLOOR=50`, `NOISY_THROTTLE_MINUTES=5`
- `GEMINI_INPUT_PER_M_TOKENS_USD=0.075`, `GEMINI_OUTPUT_PER_M_TOKENS_USD=0.30`
- `EMAIL_SEND_COST_CENTS=1`, `PAYG_PER_CALL_CENTS=12`

**Backward compatible**: orgs without a `TenantConcurrency` row use the default 2-concurrent cap; the cap simply doesn't bottle-neck low-volume tenants. Margin snapshots backfill from yesterday forward — no historical reconstruction.

**Run-book:** `docs/ops/OPS_WAVE_O3.md` + `docs/ops/DR_FAILOVER.md`.

**The ops trilogy is complete (O1→O3):**
| Wave | Theme |
|---|---|
| O1 | Observability — Sentry + OTel custom spans + Prisma slow-query log + status page + Postgres backups + load baselines |
| O2 | Self-serve onboarding — sandbox mode + 3 template campaigns + checklist + public docs site + OpenAPI publish |
| O3 | Multi-tenant fairness — per-tenant queue concurrency + noisy-neighbor breaker + per-tenant unit economics + single-region failover plan |

**The platform is now hostable for 500+ self-serve paying tenants** with sleep-through-Sunday confidence.

## Operational Hardening — Wave O4 (live, WAL archiving + PITR)

Wave O4 (track 1 of 4 candidates) closes the last embarrassing DR gap: drops Postgres RPO from 24h (daily dump) to **≤ 5 minutes** via WAL archiving + point-in-time recovery. The other O4 candidates (multi-region active-active, per-tenant DB schemas, data residency) are revenue-pulled — not built until a paying customer asks.

**What's live:**
- **`archive_command` script** ([scripts/backup/pg_wal_archive.sh](scripts/backup/pg_wal_archive.sh)) — Postgres invokes per WAL segment; uploads to `s3://${WAL_ARCHIVE_S3_BUCKET}/${WAL_ARCHIVE_S3_PREFIX}` with optional gpg AES-256 symmetric encryption. No-ops on re-invocation if segment already in S3 (crash-safe). Non-zero exit makes Postgres retry forever — never lose a segment.
- **`restore_command` counterpart** ([scripts/backup/pg_wal_restore.sh](scripts/backup/pg_wal_restore.sh)) — pulls a named WAL segment back from S3 (decrypts on the fly); silent failure on missing segment so Postgres treats it as end-of-archive.
- **PITR harness** ([scripts/backup/pg_pitr_restore.sh](scripts/backup/pg_pitr_restore.sh)) — `initdb` → `pg_restore` of base backup → wires `restore_command` + `recovery_target_time` + `recovery.signal` → starts Postgres in recovery mode → waits for promotion. End-to-end PITR in one script.
- **Health check** ([scripts/backup/wal_archive_health.sh](scripts/backup/wal_archive_health.sh)) — 5-min cron; reads `pg_stat_archiver` (last archive < 10 min, no recent failures) AND verifies S3 has a fresh object. Wire to Sentry cron monitor / PagerDuty heartbeat.
- **Monthly drill harness** ([scripts/dr/pitr_drill.sh](scripts/dr/pitr_drill.sh)) — writes `dr_heartbeat` row → forces `pg_switch_wal()` → restores to (heartbeat_time + 5s) on a throwaway PGDATA → verifies the row is present → emits JSON report with RTO. A drill not run in > 60 days = P3 ops incident.

**New env (postgres host)**:
- `WAL_ARCHIVE_S3_BUCKET` (required), `WAL_ARCHIVE_S3_PREFIX` (default `wal/`)
- `WAL_ARCHIVE_ENCRYPT_PASSPHRASE` (optional gpg AES-256)
- `ARCHIVE_MAX_LAG_SECONDS` (default 600 for the health check)

**Postgres config knobs** (set in `postgresql.conf`):
- `archive_mode = on`
- `archive_command = '/opt/callora/scripts/backup/pg_wal_archive.sh %p %f'`
- `archive_timeout = 300` — forces a segment switch every 5 min so RPO is bounded even on idle DBs

**Updated RPO/RTO matrix:**
| Failure mode | Before O4 | After O4 |
|---|---|---|
| Primary down, replica healthy | 5 min RPO / 10 min RTO | unchanged |
| Replica + primary lost | 24h RPO / 30 min RTO | **5 min RPO** / 30 min RTO |
| Logical corruption (bad migration, accidental DELETE) | full backup or nothing | **point-in-time** to ~1s before the bad write |

The third row is the silent operator-error win. No code surface change, no schema change — pure ops layer. On managed Postgres (RDS, Supabase) the `archive_command` step no-ops in favor of the provider's continuous backups; the drill harness still applies.

**Run-book:** `docs/ops/OPS_WAVE_O4.md` (incident PITR playbook, IAM policy, lifecycle policy, drill cadence, failure modes).

**Deferred O4 candidates** (revenue-pulled, not built):
- Multi-region active-active with read-local routing (~3 days; only worth it with non-us-east customers)
- Per-tenant DB schemas for compliance-heavy verticals (~2 days; only worth it once a HIPAA/FINRA prospect asks)
- Data residency US/EU/APAC (~2-3 days; piggybacks on multi-region)
