# CAL-069 — The production settings the app can't work without

**Approved by Kavinda on 2026-12-26 (D-018)**, knowing that campaign calls and lead searches work, and cost money,
after the next deploy.

## Changes

- **Compose (compact and tiny), all three bundles:** `SECRETS_BACKEND: db` (a value in `.env` is ignored), `SECRETS_ENCRYPTION_KEY`,
  `DNC_HASH_PEPPER`, `INTERNAL_SERVICE_TOKEN`. The last three are required (`${X:?}`): `docker compose` stops before
  it changes anything.
- **`LEAD_SERVICE_URL`** for `core` and `io`; `STRIPE_SECRET_KEY` for `core` (invoices in a data export).
- **`core` gets no Vapi key.** calling-service in `io` dials with its own. The worker's check of its own copy, which
  failed every campaign, is gone; if `io` has no key, calling-service says so and the campaign is paused.
- **crm-service** reads the Stripe key with `getServiceSecret` (logged, rotation takes effect) instead of `process.env`.
- **`internalHeaders()`** in `@callora/shared` (main session signs off the shared change): with the token set, `io`
  refuses every `/internal` request without it. 22 requests didn't send it, the one for each campaign call included.
  `tests/internal-token.test.ts` finds a new one that forgets it.

- **Spend cap before every real call** (review finding 2): `VapiService` reserves 50 cents
  (`SPEND_CAP_CALL_TRIGGER_CENTS`) before the claim or the charge, for campaign, follow-up, outreach and demo calls. The
  default caps of $100 a day and $1,000 a month then allow about 200 calls a day. Cap reached: the campaign pauses.
  Billing doesn't answer: no call, and the run asks again later (D-016).
- **Start is refused while no lead has consent on record** (409 with an explanation): each lead would be skipped for good.
- **`SECRETS_ENCRYPTION_KEY`** may be base64 or 64 hex characters. The guide and the template said hex, which failed.

## Not included

- **Campaign calls don't reach anyone yet:** nothing records consent (CAL-095), and new organisations have no number.

- `CALLING_SERVICE_URL` for `edge` and `io`: signup and checkout would then buy phone numbers. After CAL-037 part 8 and
  the check of Vapi's price (D-016). Until then a deleted customer's number isn't released, and the admin's number
  pages don't work.
- The rest is CAL-199 in the backlog.

## Deploy

1. Add the three secrets to `/srv/callora/.env`: `openssl rand -base64 32` for `SECRETS_ENCRYPTION_KEY`,
   `openssl rand -hex 32` for each of the others; keep any that exist.
   `DNC_HASH_PEPPER` must never change afterwards.
2. Deploy all bundles together: an old `core` doesn't send the token to a new `io`.

## Log

- 2026-12-26: built. The call crash check (48 cases, real bundles) passes with the token on.
- 2026-12-26 after the review (FAIL): findings 1 to 5 fixed. 7 can't happen yet: scores go to 10 and the email asks for 60 (CAL-177).
