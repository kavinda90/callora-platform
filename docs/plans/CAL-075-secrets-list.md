# CAL-075 — The admin secrets list shows no part of a vendor key

needs-approval: no (backlog order, D-010) · type: security · owner: backend-dev · services: platform-service, `shared/`

## Spec

**Problem.** `GET /api/platform/secrets` returned the first and last four characters of every stored vendor key to any platform user, not only
super-admins. CLAUDE.md rule 2 says a key is never returned, not even masked.

**Acceptance criteria**
1. For a key, the response has `isSet`, `updatedAt` and `updatedBy`, and `preview: null`. No part of the key appears, for any role.
2. `cleartext` entries (IDs and settings) show their value to super-admins only; others get `isSet` and `preview: null`.
3. A stored value that can't be decrypted still shows `DECRYPT_ERROR`, without its text.
4. Saving and removing a key work as before, for super-admins only.
5. The admin page works unchanged: it shows "set" or "empty" and leaves the preview blank.
6. Full build and `npm run test:all` pass.

**Out of scope.** An audit row for viewing the list, because it no longer reveals anything secret.

## Technical plan

Change the route only; the response keeps its shape. `maskSecret` has no other caller, so it is removed from `shared/` (sign-off: one unused export).
No schema, dependency or frontend change. Rollback: revert.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 main session: implemented with 5 tests, 3 of which fail on the old code (3fcd5e9); full build and all tests pass
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-075-security.md)
- 2026-12-25 main session: review findings 1 to 3 fixed (4cb1f92); 10 tests in this file. Findings 4 and 5 are older and go to the CAL-073 branch
