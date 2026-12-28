# CAL-082 security review: one check of the internal token in the bundles (#160)

**Verdict: PASS WITH NOTES**

Branch `cal-082-io-internal`, commit b4f0d0d, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy. *Read* = by reading only. Not in scope: the standalone gateway, used only in development.

With the token set, no internal route in `core`, `io` or `edge` answered without it. Nothing has to be fixed before the merge.

## Findings

### 1. Low: without a token in the settings, the bundles start and let everything through
`shared/src/internal.ts:22`, `bundles/*/src/index.ts` (`requireSigningSecrets`) (*Read*)

Both production compose files refuse to start without `INTERNAL_SERVICE_TOKEN`, so this needs another way of starting the app. The bundles list the token as optional, so in production they complain
about a weak one but not about a missing one. This is an older gap, and the backlog item already asks for it ("refuse to start without it"). *Fix:* make it required when `NODE_ENV` is `production`.

### 2. Low: two mistakes in the check would go unnoticed
`tests/email-size-route.test.ts` (*Run*)

Letting an empty header pass, and refusing everything when no token is set, both pass the three test files that cover this. The code is right in both cases. *Fix:* a small unit test of
`requireInternalToken`: no header, empty, wrong, repeated, right, and no token set.

### 3. Info: the frontend's two internal requests can't reach `io` in production
`frontend/src/app/actions/phone-number.ts`, `spend-cap.ts`; `docker-compose.compact.yml`, `frontend` (*Read*)

Both send the token if they have one. But the frontend container gets neither the token nor the addresses of `io`, so both requests already fail today and the page shows no figures. This branch
doesn't change that. *Fix:* when the addresses are added, add the token with them, or go through `edge` with the customer's login, which keeps the token out of the frontend. The
second is better. It isn't in the backlog yet; CAL-199 has the other missing addresses.

## The questions

1. **Can a route still be reached without the token?** No. I took all 22 internal routes from the running apps (4 in `core`, 16 in `io`, 2 in `edge`) and asked for each in 15 spellings: case,
   double slashes, encoded characters, extra parts, full addresses and more. Each was sent without a header, with an empty one, a wrong one and a repeated one (1320 requests). The plain path always got
   401, and no other spelling reached a route (*Run*). `edge` passes some odd spellings under `/api` on to `core` as it does for any path there; `core` refuses them or doesn't know them (*Run*).
   `edge` adds no token to what it passes on, so a visitor gains nothing by it (*Read*). Before the check come only health, metrics, the unsubscribe link, and in `edge` the status page and the two
   signed webhooks, each on one exact path (*Read*).
2. **Do all callers send it?** Yes. All service callers of an internal route send the token, including the ones a bundle makes to itself: qualification in `core`, and billing, email and
   spend cap in `io` (*Read*). `edge` calls `io` for emails with it. For the frontend, see finding 3. Some callers have no address for the other bundle in production; that is CAL-199.
3. **Is the comparison right?** Yes. A missing, empty or repeated header is refused (*Run*). It compares hashes of equal length in constant time. An empty token in the settings counts as not set
   (finding 1).
4. **Do the tests prove what they say?** Yes, apart from finding 2. With the check removed, or moved behind the services, in any of the three bundles the tests fail, also in `io`, where calling-service's own
   check would hide it. Accepting any token, a token with the same start or a missing header fails too (*Run*). The new line in `rate-limits.test.ts` is right: the check itself has no limit of its own that
   shows in the answer, and the general limit by address comes first.

## Tests run

The three test files pass (143 tests). 11 mistakes: 9 caught, 2 not (finding 2).

## Summary for Kavinda

Services talk to each other over internal addresses that customers must never use. Until now, one of the three programs relied on the order in which its parts were loaded, and another had no check. Now
all three ask for the shared token first. I found no way around it, and the services all send it. The pull request can be merged. Later, the programs should refuse to start in production when the token is missing.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** fixed. In production the bundles don't start without the token, nor with a weak one or one that equals a login secret. Development goes on without it.
- **2:** fixed with unit tests of `requireInternalToken`.
- **3:** added to CAL-199.
