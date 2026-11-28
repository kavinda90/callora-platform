# CAL-021 — role changes revoke sessions

needs-approval: no · type: security · owner: backend-dev · services: campaign-service

## Spec

**Problem.** Role checks (e.g. `requireRole("ADMIN")` in auth-service and campaign-service) trust the `role`
claim inside the JWT, which lives 7 days. `PATCH /api/settings/team/:userId/role` changed the role in the
database only, so a demoted admin kept admin powers until their token expired. Found in the CAL-003 review.

**Acceptance criteria**
1. Changing a user's role (up or down) increments their `tokenVersion`, so all their existing JWTs are rejected.
2. Setting the same role again changes nothing and logs no one out.
3. Existing guards still hold: ADMIN-only, same-org target only (404 otherwise), last admin can't be demoted,
   invalid roles rejected, response has no internal fields.

## Technical plan

**Approach.** One change in `services/campaign-service/src/routes/settings.ts`: add
`tokenVersion: { increment: 1 }` to the role update, with an early return when the role is unchanged.
Every service's `requireAuth` already compares `tokenVersion`, so no other service changes.
The only role-changing path in the codebase is this route (checked with grep for `prisma.user.update`).

**Changes by owner.** backend-dev: `settings.ts`. qa: `src/__tests__/settings-role-change.test.ts`.

**Follow-up (not in scope).** The tenant frontend doesn't redirect to login on a 401 (`frontend/src/lib/api.ts`
`fetchWithAuth`), so a revoked user sees an error instead of the login page → CAL-023.

## Log
- 2026-11-28 product-owner: spec written from CAL-003 security finding #2
- 2026-11-28 architect: technical plan written
- 2026-11-28 backend-dev: tokenVersion bump on role change, no-op for unchanged role
- 2026-11-28 qa: 8 tests (demotion, promotion, no-op, cross-org 404, last admin, invalid role, non-admin 403, response shape); 3 fail without the fix
- 2026-11-28 security-reviewer: PASS
