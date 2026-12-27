# CAL-094 — security review

Branch `cal-094-request-limits`, commit 63f4af3 vs origin/main (f98f17a) · Reviewer: security-reviewer · 2026-12-26
Plan: `docs/plans/CAL-094-request-limits.md`

**Verdict:** PASS WITH NOTES

Nothing has to be fixed before merging. One login gets one allowance, and I found no legitimate caller that is refused now. The new address limit can still be avoided with another way of writing the path. No off-limits file, migration or dependency changed. *Run* means I ran it; everything else is by reading.

## Before go-live

### Low
**1. The address limit can be avoided with `//api/…` or `/%61pi/…`.** `bundles/edge/src/index.ts:275`.
The limit is mounted on `/api`, and Express doesn't recognise these forms as that path. The JSON parsers behind it have no path, so they still read the body.
*Run against the real edge app:* with the address used up, `/api/nothing`, `/API/nothing` and `/api//nothing` answer 429. `//api/nothing`, `/%61pi/nothing` and `/./api/nothing` answer 400 for unreadable JSON. 1500 such requests in a row were never refused.
From memory, Caddy cleans and decodes a path only to choose the route and passes the original on, so at least the first two should reach `edge`. Not run: Caddy isn't installed here.
*Effect:* small. No route is reached this way (`//api/auth/login` answers 404); it only costs parsing. But it is the gap that this task closes.
Fix: `app.use(addressLimiter)` without a path. Health, metrics, status and both webhooks are above it, and private addresses are skipped. Correct the comment above it and the list in "no route without a limiter", which fails otherwise, and add `//api` to the new test.

## Later

### Low
**2. No test notices if the address limit moves above the webhooks** (*run*). Stripe's and Vapi's calls would then count against 1200 a minute per address, and a refused Vapi report can be an opt-out. Fix: use up an address, then expect the Stripe and Vapi webhooks to get through. They do today (*run*).

**3. The platform login still reads the token the old way.** `services/platform-service/src/middleware/platformAuth.ts:32` uses `split(" ")[1]`. It gives no second allowance, because platform requests are limited by address only. Fix: read it the same way when that file is next changed.

## Older, before cold email is switched on

### Medium
**4. Unsubscribing shares 120 requests a minute with opens and clicks from the same address.** `/api/email` and `/api/cold-email/track` use one `apiLimiter`, which counts by address without a login (by reading). Mail providers load pictures and send one-click unsubscribes from their own servers, so many recipients can share an address.
*Failure:* a campaign's opens use up the allowance, and an unsubscribe gets 429. The person goes on receiving mail (CASL). The new limit makes this no worse, because 120 is reached first.
Fix: give the unsubscribe routes a limit of their own, high and above `addressLimiter`, as Vapi's webhook has.

## Answers

**1. Reading the token**
- **Refused now:** only a header with something after the token. The frontend, the load tests and the API keys all send `Bearer <token>`. API keys were already read this way. Internal calls use `x-internal-token`. GHL's routes don't use our login. I found no mobile app in the repository.
- **Accepted now:** two spaces after `Bearer`, as the gateway already did.
- **Two allowances:** no. `<token>` and two spaces count together, and `<token> x` gets 401 (*run*).

**2. The key with the token version**
- **Another user's allowance:** not without a login signed for that user. An operator who impersonates a customer shares that user's allowance, as before.
- **Odd versions (*run*):** `0`, `"0"`, `null`, none, `"abc"`, `{}` and `[]` all count as version 0, and `1`, `"1"`, `[1]` and `true` as version 1. Only our own server signs tokens, and logins and impersonation always carry the number.
- **More than one:** each old version has its own 120, but every service refuses those tokens. The unsubscribe link has no user id, so it counts by address.

**3. The address limit**
- **Before it:** `/health`, `/metrics`, `/api/status`, the Stripe and Vapi webhooks, and requests from a refused origin, which get a cheap 403. `/internal` isn't sent to `edge` by Caddy.
- **Forged `X-Forwarded-For`:** Caddy overwrites it, and port 4000 is only open on the server itself. A private address can't be faked from outside.
- **Our frontend:** not limited, because its address is private. When it signs someone in, it passes on the visitor's address, which then counts, as it should.
- **An office:** people use the app through the frontend, so they don't add up here. Direct callers would need ten users at their own limit of 120.
- **API customers:** stopped by 120 a minute per address before this limit.
- **Resend and GHL:** `edge` has no route for their webhooks yet (CAL-030). Those routes must go above this limit.
- **Memory:** about 225 bytes for each address (*run*, 500,000 addresses), forgotten after one to two minutes. IPv6 counts per network, not per address. `edge` has 512 MB, so this takes well over a million addresses within two minutes.
- **The separate gateway** has no address limit. Production uses `edge`.

**4. Tests:** of 10 parts undone or changed, 9 are noticed. The other is finding 2.

## What I ran
- The root tests in a copy: 1475 of 1475 pass. `tsc` for shared and the gateway is clean.
- Path forms, token versions and token forms against the real edge app, with fakes behind it.
- 10 parts undone, and a memory measurement. The copy is removed.
- Not run: Caddy, Docker, and real mail providers.

## Summary
The change does what the plan says: an old login can't use up its owner's allowance, and a token is read the same way in the gateway and the services. Before go-live, mount the address limit without a path, so that `//api` counts too; it is one line and could go into this pull request. Before cold email is switched on, give unsubscribe links their own limit, so that opens can't block them.

## After the review (main session)
- 1 and 2: fixed, with tests. The limit is on every path now, and the tests notice if it moves above the webhooks.
- 3: accepted, platform requests are limited by address only.
- 4: filed as CAL-206.
