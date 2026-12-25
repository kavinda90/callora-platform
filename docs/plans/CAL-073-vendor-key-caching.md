# CAL-073 — Vendor keys are read each time, not kept until a restart

needs-approval: no (backlog order, D-010) · type: security · owner: backend-dev · services: billing, calling, campaign, lead, notification

## Spec

**Problem** (`docs/reviews/CAL-062-security.md`, finding 7 and bypass table).
- One failed read of the Stripe key was remembered, so checkout, the portal and the Stripe webhook failed until a restart.
- Stripe, Vapi, Places and Gemini clients kept their key for the life of the process: a rotation needed a restart, and the access log showed only the first use.

- Found in the CAL-075 review (findings 4 and 5): a failed outreach call logged the whole axios error, with the Vapi key in its request headers. Stripe's
  error text, which can quote part of the platform key, was returned to customers and put in the data export.

**Acceptance criteria**
1. After a failed or empty read, the next Stripe request reads the key again and works.
2. After a rotation, each client uses the new key once the 60-second cache expires, with no restart.
3. Each use goes through `getServiceSecret` / `getSecret`, so it is recorded in `KeyAccessLog`.
4. If the key can't be read, the request fails. The old key is not used instead.
5. A test fails if a service keeps a vendor key or client at module level again.
6. An error from `vapiClient.ts` holds no request, headers or key, however it is logged.
7. Customers see Stripe's text for card errors only, and otherwise a fixed message. The Stripe webhook's error answers are fixed too; their status codes don't change.
8. Full build and `npm run test:all` pass.

**Behaviour change.** Once the 60-second cache has expired, vendor calls fail while the secret store can't be read. Before, a key already in memory kept working.

**Out of scope.** Keys read straight from `process.env` (CAL-074), including `crm-service/src/lib/stripe.ts`. Nothing here starts a new call, email or charge.

## Technical plan

Ten files, same change: remove the module-level key or model. The Gemini client is cheap to build and opens no connection, so it is built per call. The
Stripe client is reused while the key is unchanged, to keep its connections. No schema, dependency or `shared/` change. Rollback: revert.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 main session: implemented with tests (5320cb7); the new tests fail on the old code; full build and all 1,859 tests pass
- 2026-12-25 security-reviewer: FAIL until findings 1 and 4 are fixed (docs/reviews/CAL-073-security.md)
- 2026-12-25 main session: findings 1 and 4 fixed (616b476); CAL-091 and CAL-092 filed for 1, 2, 5 and 6; finding 3 goes to CAL-081
- 2026-12-25 security-reviewer: re-review, FAIL until R1 and R2 are fixed
- 2026-12-25 main session: R1 and R2 fixed with tests (0e56e34); R3: CAL-092 extended, the CAL-081 note is in its plan
- 2026-12-25 security-reviewer: third check, PASS WITH NOTES
