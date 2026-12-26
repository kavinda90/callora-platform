# CAL-069 — The production settings the app can't work without

**Approved by Kavinda on 2026-12-26 (D-018)**, knowing that campaign calls and lead searches work, and cost money,
after the next deploy.

## Changes

- **Compose (compact and tiny), all three bundles:** `SECRETS_BACKEND` (default `db`), `SECRETS_ENCRYPTION_KEY`,
  `DNC_HASH_PEPPER`, `INTERNAL_SERVICE_TOKEN`. The last three are required (`${X:?}`): `docker compose` stops before
  it changes anything.
- **`LEAD_SERVICE_URL`** for `core` and `io`; `STRIPE_SECRET_KEY` for `core` (invoices in a data export).
- **`core` gets no Vapi key.** calling-service in `io` dials with its own. The worker's check of its own copy, which
  failed every campaign, is gone; if `io` has no key, calling-service says so and the campaign is paused.
- **crm-service** reads the Stripe key with `getServiceSecret` (logged, rotation takes effect) instead of `process.env`.
- **`internalHeaders()`** in `@callora/shared` (main session signs off the shared change): with the token set, `io`
  refuses every `/internal` request without it. 22 requests didn't send it, the one for each campaign call included.
  `tests/internal-token.test.ts` finds a new one that forgets it.

## Not included

- `CALLING_SERVICE_URL` for `edge` and `io`: signup and checkout would then buy phone numbers. After CAL-037 part 8 and
  the check of Vapi's price (D-016). Until then a deleted customer's number isn't released, and the admin's number
  pages don't work.
- The rest is CAL-199 in the backlog.

## Deploy

1. Add the three secrets to `/srv/callora/.env`, each its own `openssl rand -hex 32`; keep any that exist.
   `DNC_HASH_PEPPER` must never change afterwards.
2. Deploy all bundles together: an old `core` doesn't send the token to a new `io`.

## Log

- 2026-12-26: built. The call crash check (48 cases, real bundles) passes with the token on.
