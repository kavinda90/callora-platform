# CAL-080 — A crafted link can't run a script on the connection pages

needs-approval: approved (Kavinda, 2026-12-25) · type: security · owner: backend-dev · services: crm, calling

## Spec

**Problem.** `GET /api/ghl-oauth/callback` and `GET /api/calendar-oauth/callback` need no login and answer in HTML on the app's own domain. Both
put the link's `error` text in the page unescaped, so a crafted link can run a script there and could take over a signed-in user's account
(`docs/reviews/CAL-068-security.md`, finding 2). When the token exchange fails, both also show the vendor's error text or a database error. A
repeated parameter (`state=a&state=b`) is an array and throws.

**User story.** As a signed-in user, opening a link to a connection page can never run someone else's code.

**Acceptance criteria**
1. For both callbacks, no part of any query value appears in a response. Tried with `error`, `code` and `state`, each as a script tag, a repeated
   parameter and a nested object (`error[x]=`).
2. Every 4xx and 5xx answer from them is `text/plain` with a fixed message.
3. When the exchange or the database write fails, neither the response nor the log holds the vendor's response text, the code, a token or Prisma
   text. The log keeps a short reason such as `google_token_exchange_failed:400`.
4. A parameter that is not a single string gets 400, and nothing is exchanged or saved.
5. Unchanged: a valid callback saves the same connection and redirects to the same address; a missing, forged or expired `state` gets 400; the
   organisation comes only from the signed `state`.
6. Full build and `npm run test:all` pass.

**Out of scope.** Tying `state` to the browser (CAL-084), encrypting tokens (CAL-083), a content security policy, and other routes' `err.message` in
JSON (CAL-022). I searched every response in `services/` and `bundles/`: no other route sends request input as HTML.

## Technical plan

The same edit in both handlers: `res.type("text/plain")` first, fixed messages, and `typeof` checks in place of the cast on `req.query`. The logged
reason is only the leading identifier of the error message. Two services in one change, by the main session, because the bug and the fix are the
same. No schema, `shared/` or dependency change. Doesn't overlap with CAL-067, which edits other files. Rollback: revert.
qa covers criteria 1 to 5 in each service's `__tests__/`.

## Log
- 2026-12-25 main session: spec and plan written
- 2026-12-25 main session: both callbacks fixed (fb44eda); full build and existing tests pass
- 2026-12-25 qa: tests for criteria 1 to 5 on both callbacks (51); mutations and pre-fix code fail them; test:all (1374) and full build pass (ff4ee94)
- 2026-12-25 security-reviewer: PASS WITH NOTES (docs/reviews/CAL-080-security.md); backlog wording corrected, the other two notes added to CAL-022
