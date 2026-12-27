# CAL-094 — Gaps in the request limits

- The limit of a signed-in user counts per user **and** token version. A stolen login from before a password reset can't
  use up its owner's allowance any more.
- The services read a bearer token as the gateway does: everything after `Bearer `. `Bearer <token> x` was accepted by
  the services but counted by address, which gave a second allowance. It is refused now. Shared change, signed off by the
  main session.
- In the `edge` bundle every request also counts against its address: 1200 a minute. Unreadable JSON and unknown
  paths were never counted. Webhooks (Stripe, Vapi) and `/api/status` come before it. Private addresses, such as our own
  frontend's, aren't limited.

No migration, no new setting, no new dependency.

## Log

- 2026-12-26 built by the main session.
- 2026-12-26 security review: PASS WITH NOTES. Findings 1 and 2 fixed; 3 accepted (platform requests count by address
  only); 4 is CAL-206.
