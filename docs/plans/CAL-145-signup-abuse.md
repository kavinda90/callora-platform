# CAL-145 — Sign-up can't be used to mail strangers

**Problem.** Anyone could sign up with someone else's address and a name like "you won, claim at https://…". We then mailed that text to the address twice, from our own domain. The limit of 5 sign-ups an hour existed only in the standalone gateway, not in the `edge` bundle that production uses. Requests from our own web pages skipped every login limit, because they all came from the frontend's private address.

## Acceptance criteria
1. No email to an unverified address holds text typed at sign-up: verification, resend and password reset.
2. The welcome email goes out once, after the address is verified. A failure there doesn't undo the verification.
3. Names of people and companies: 1 to 80 characters, one line, no `://` or `www.`. The form shows why a sign-up was refused.
4. One person gets at most five password and verification emails an hour, whoever asks. The public answers don't show that the limit was reached.
5. `edge`: 5 successful sign-ups and 10 requests for a password or verification email an hour for each visitor's address (`SIGNUP_IP_LIMIT`, `FORGOT_IP_LIMIT`). Failed sign-ups don't count.
6. The frontend passes the visitor's address on for sign-up, login (customers and admin), reset, verification and resend. So the login limit of 200 in 15 minutes now counts for each visitor.

## Choices
- **The visitor's address** comes from `X-Forwarded-For`, which Caddy overwrites and `edge` reads with `trust proxy: 1`. A request without it (health checks, the frontend itself) stays unlimited, as before.
- **Counts are in memory.** `edge` is one process. A restart resets them.
- **Names like "Booking.com" are allowed.** A mail program may turn them into a link, but only the verified owner sees them.

## Not in this item
- Login has no lockout per account: CAL-154. An old comment in `edge` said it had.
- The captcha check (`platform-service/src/risk/signupRisk.ts`) is still called by nothing: CAL-155.

No migration, no new dependency.

## Log
- 2026-12-25 main session: planned and built; tests in `signupAbuse.test.ts` and `tests/rate-limits.test.ts`
