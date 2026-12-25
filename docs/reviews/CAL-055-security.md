# CAL-055 — security review

Branch `cal-055-mask-suppressions` vs `origin/main` (commits 261fa17..b8f59c5; production change 3379716). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-055-mask-suppressions.md`. Origin: `docs/reviews/CAL-038-security.md` finding 2 (F-3, Medium).

**Verdict:** PASS WITH NOTES

CAL-038 finding 2 is fixed. `GET /api/compliance/suppressions` returns the caller's own rows only, and I found no way to see, count or infer
another tenant's or a global row through it. The branch adds no finding. All four findings below pre-date it and none blocks the merge.

## Verified independently
- `npx tsc -p services/calling-service --noEmit`: exit 0. `npm test -w @callora/calling-service`: 4 files, 61 tests pass (40 new).
- Diff scope: one production file, tests, the plan and the backlog. No schema, migration, shared, dependency or §7 file.
- **Real Postgres.** I ran the committed router with the real `authenticate` and shared client on Postgres 17 with Prisma 5.22, in a scratch
  cluster I created and removed. All migrations were applied, with only the pgvector parts stubbed. Data: 37 org-a rows (30 sharing one
  `createdAt`), 20 org-b and 20 global rows. All pass/fail checks passed.

## Tenant isolation
- **List.** Walks at limits 1, 2, 3, 7, 36, 37 and 200 each returned the 37 own rows once, in order, with full pages and nothing foreign. A
  second org with 2,000 rows from one bulk insert paged completely at limits 10, 50 and 200. An org with no rows gets an empty list.
- **Foreign cursor.** Global, org-b and unknown ids give the same bytes: `{"items":[],"nextCursor":null}`. Repeated, array, object and empty
  cursors are treated as no cursor.
- **Timing.** Median of 600 requests, two rounds: unknown 632/499 us, org-b 550/506 us, global 540/481 us. The order changes between rounds, so
  there is no usable signal. All three cases stop after the same primary-key lookup.
- **Limits.** 0, NaN, text, empty and repeated give 50. Negative and `-1e999` give 1. Huge and `1e999` give 200. Some fractions return 500
  (finding 4), decided only by the caller's own row count. No response held foreign data.
- **Errors.** A NUL byte in the cursor returns 500 with a Prisma message (finding 3). It holds no row data.
- **DELETE** of a global id: 404, nothing deleted. The code is unchanged.

## Prisma behaviour
- **The developer's claim is confirmed, and it depends on the order.** With `[{ createdAt }, { id }]`, Prisma resolves the cursor in SQL by
  subqueries on `id` alone, outside `where`. An excluded global cursor returned 35 own rows; an unknown id returned none. That difference
  would reveal that the id exists, so the scoped lookup at `compliance.ts:201-207` is needed.
- With `createdAt` alone, Prisma pages in memory instead: the cursor query has no `LIMIT`, and an excluded cursor returns nothing.
- The final query is `WHERE "organizationId" = $1 AND (...) ORDER BY "createdAt" DESC, "id" DESC LIMIT`. The filter is in the database.
- `where: { organizationId: undefined }` matched all 77 rows, so the guard at `:193` protects against a real failure.

## Authentication
- `authenticate` (`calling-service/src/middleware/requireAuth.ts:43-53`) already rejects a token without a usable org. Missing, null, number,
  object and array values give 401 because `findUnique` throws; empty and unknown orgs give 401; a suspended org gives 402. Wrong-key and
  `alg: none` tokens give 401. The new route guard is a second layer.
- Unsubscribe links carry a JWT signed with the same `NEXTAUTH_SECRET`, but its claim is `orgId` (`coldEmailRender.ts:69-85`). The gateway accepts
  that alias (`tenantAuth.ts:42`); this service does not, and returned 401.

## Other places global rows could appear
I searched every use of the model, raw SQL and tenant routes in all services, both gateways, `shared` and the frontend. **No other tenant endpoint
or export returns suppression rows**, so the spec is right.
- Gateway and edge bundle only proxy this path. The GDPR export (`crm-service/src/routes/privacy.ts:74-150`) has no suppression table.
  analytics-service never reads it. Email-marketing and cold-sequence routes use it only as a filter and return counts (accepted in the spec).
- The *reason* of a global row can be copied into the sending org's own records: `EmailLog.error` (`notification-service/src/lib/email.ts:107`),
  which the GDPR export returns, and `ColdSend.skipReason` (`coldSendWorker.ts:113`), which no route returns. This concerns an address the tenant
  already holds and names no other tenant. The `EmailLog` path is latent: automation runs, its only caller, currently carry no address. If
  automations go live, store `suppressed` without the reason when the matched row is global.
- Logs: I found no suppression address logged on purpose. The raw error log at `resendWebhook.ts:197` can contain row values; CAL-048 covers it.

## Findings
**1. Low for security, but a real functional bug (pre-existing): `GET /dnc` loses and repeats rows.** `compliance.ts:73-78` orders by
`createdAt` alone. I imported 2,000 numbers through `POST /dnc/import`; they shared 4 timestamps. Paging the list then showed only 1,016 distinct
rows at limit 10, 1,065 at 50 and 1,257 at 200, with some repeated. Ties are normal here, because each import chunk of 500 is one insert.
Scenario: a tenant checks its DNC list after an import and concludes that numbers are missing, or cannot find an entry to remove. Each later page
also loads all remaining rows. **Dialling is not affected:** the checks look the number up directly (`compliance/dnc.ts:62`,
`services/vapi.ts:59`). **It does not leak across tenants:** `where` is the caller's org only, global rows are never listed, the response has
no phone or hash, and org-b, global and unknown cursors all returned an empty page.
Fix: add the `id` tiebreaker **together with** the org-scoped cursor lookup, string check and org guard used in `/suppressions`. The tiebreaker
alone would make a foreign cursor distinguishable from an unknown one.

**2. Medium (pre-existing, not caused by this route): revoked tokens still work here.** `calling-service/src/middleware/requireAuth.ts:43-53` checks
the signature and the org status but not `tokenVersion`, which auth-service does check (`auth-service/src/middleware/requireAuth.ts:55-61`).
Scenario: a token is stolen and the user's tokens are revoked. Auth-service refuses it, but it still reads and edits that org's DNC and suppression
lists until it expires (7 days by default, `shared/src/auth/index.ts:64`). It stays inside that one org. Fix: the same check in the services'
middleware, as its own backlog item.

**3. Low (pre-existing, CAL-022): 500s return internal details.** `compliance.ts:229`, and the same pattern across this file. `?cursor=%00` returned
the server file path and several lines of source code. No tenant data or secret was in it. Fix: a generic message. CAL-022 names "other services"
generally, so make sure it includes this file.

**4. Low (pre-existing): a fractional `limit` can return 500.** `compliance.ts:196` and `:226`, and the same in `/dnc` (`:70`, `:86`).
`?limit=2.5` makes `rows[limit - 1]` undefined when there is another page. It only breaks the caller's own request. Fix: `Math.trunc`. It can ride
with finding 1.

## Not verified
- The request path through a running gateway or edge bundle. I read the proxy code and called the calling-service router directly.
- Timing over a real network or with a large table.
- Other lists that order by `createdAt` alone with a cursor, such as `coldEmailSequences.ts:475-478`. They probably share finding 1's bug.

Accepted and not counted as findings: tenants no longer see complaints about their own mail in this list, and enrolment and import counts show
that a submitted address is blocked.

## Summary for the human
CAL-055 is safe to merge. Customers now see only their own blocked addresses, and guessing at other customers' entries gives the same empty answer
as a made-up id. I confirmed this on a real Postgres database, including paging, odd inputs and bad tokens. Nothing else shows these shared
entries to customers, so this item no longer holds up CAL-030. Two older problems deserve backlog items: the Do Not Call list endpoint skips
many rows after a bulk import (calls are still blocked correctly, and nothing leaks between customers), and a login token that has been revoked
keeps working in calling-service until it expires.
