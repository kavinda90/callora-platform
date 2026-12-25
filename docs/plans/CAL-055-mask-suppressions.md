# CAL-055 — Keep global suppression rows out of the tenant list

needs-approval: yes (Kavinda asked for this item to be started 2026-12-25) · type: security · owner: backend-dev · services: calling

## Spec

**Problem.** `GET /api/compliance/suppressions` (`services/calling-service/src/routes/compliance.ts:188-215`) returns the caller's rows and
every global row (`organizationId: null`, `:194`), and masks only COMPLAINED (`:204`). A global BOUNCED row therefore shows one tenant's
recipient, in full, to every tenant. Source: CAL-038 security review, finding 2.

**User story.** As a tenant, other tenants never learn who I email from the suppression list.

**Decision: leave global rows out of the list; do not mask them.**
- `maskEmail` (`:239-244`) keeps the domain and the first and last characters. At a small business domain that can still name a person, and
  `ab@` or shorter hides only the local part while leaving the domain.
- The rest of a masked row (`id`, `reason`, `source`, `createdAt`) still says that some tenant's mail bounced or drew a complaint, and when.
- Nothing in `frontend/src` or `docs/public` uses this endpoint, so no screen or documented contract depends on global rows.

**Acceptance criteria**

Checked by tests in `services/calling-service/src/__tests__/`.

1. With rows for org A, org B and global rows of reason BOUNCED, COMPLAINED and UNSUBSCRIBED, org A receives its own rows only. No global or
   org B `id` or address, full or masked, appears anywhere in the response.
2. Org A's rows are returned as today: same fields, `organizationScope: "TENANT"`, newest first, address in full except COMPLAINED rows,
   which are masked with the existing `maskEmail`.
3. The filter is applied in the database query, not after it. With global rows interleaved by date and `limit=2`, following `nextCursor`
   returns every org A row exactly once, each page but the last is full, and the last has `nextCursor: null`.
4. A request with `cursor` set to a global or org B row id returns no row other than org A's.
5. If the authenticated user has no non-empty `organizationId`, the response is 401 and no suppression query runs. A plain
   `organizationId: undefined` filter would match every tenant's rows, which the present `OR` form does not.
6. `DELETE /suppressions/:id` is unchanged: a global or org B id returns 404 and nothing is deleted.
7. No schema change and no new dependency. `npx tsc -p services/calling-service --noEmit` and `npm test -w @callora/calling-service` pass.

**Behaviour changes to expect**
- Tenants no longer see platform-wide blocks in this list. That includes complaints about their own mail, which are always global, and
  bounces that could not be attributed. Campaign and sequence statistics still show those outcomes.
- Sending is unaffected: the send paths check global rows themselves.

**Out of scope**
- Error messages returned on 500s (`:213`, CAL-022).
- A separate tenant view of its own complaints, and any change to which rows are written (CAL-033) or to `emailCompliance.ts` (CAL-034).

**Compliance / security notes**
- Tenant isolation (CLAUDE.md rule 1). Suppression enforcement (rule 5) is unchanged.
- I found no other tenant-facing endpoint or export that returns suppression rows. The GDPR export
  (`services/crm-service/src/routes/privacy.ts`) has the org's own `EmailLog` rows but no suppression table.
- A smaller signal remains and is accepted here: a tenant who submits an address can tell it is blocked from the enrolment and CSV import
  counts (`notification-service/src/routes/coldEmailSequences.ts:365-367`, `:458-462`; `routes/emailMarketing.ts:794-838`). It reveals
  nothing about an address the tenant does not already hold, or who caused the block. No follow-up proposed.

## Technical plan

One file of production code, `services/calling-service/src/routes/compliance.ts`. No schema, dependency or `shared/` change.

**backend-dev**, in `GET /suppressions` (`:188-215`):
1. If `organizationId` is not a non-empty string, return 401 before any query (criterion 5).
2. Query `where: { organizationId }` with the existing order, `take` and cursor.
3. Criterion 4: a `cursor` that is not one of the caller's rows must neither return other rows nor reveal that the row exists. Prisma
   positions on the cursor row before filtering, so check what a foreign id does; if it changes the page, look the cursor up scoped to the
   org first and treat a miss exactly like an unknown id.
4. Keep the response shape. `organizationScope` is then always `"TENANT"`. Update the route comment.

**qa:** tests for criteria 1-6. No test file covers this route today. The fake must apply `where`, `orderBy`, `take`, `skip` and `cursor`
like Prisma, or pagination tests prove nothing.

**Risk:** low. **Rollback:** revert the PR.

## Log
- 2026-12-25 product-owner: spec
- 2026-12-25 main session: technical plan (single-route change, no architect run)
- 2026-12-25 backend-dev: GET /suppressions lists own rows only; 401 without org, org-scoped cursor lookup, id tiebreaker for createdAt ties (3379716)
- 2026-12-25 qa: 40 tests for criteria 1-6 with a Prisma-like fake, 10 mutations all caught, no production bug found (9f4fd8e)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-055-security.md); existing findings to be filed as backlog items
