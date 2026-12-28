# CAL-084 security review: a connection is finished in the browser that started it (#163)

**Verdict: PASS WITH NOTES**

Branch `cal-084-oauth-browser`, commit 05d21b2, reviewed 2026-12-27 against `origin/main`.
*Run* = tried in a throwaway copy with its own Postgres. *Read* = by reading only. No vendor was contacted and no real browser was used.

## Findings

### 1. Low: another site on the same domain could replace the cookie
`frontend/src/lib/connectKey.ts:5`, `shared/src/oauthConnect.ts:15` (*Read*)

The connect routes give the key to whoever calls them with a customer's login, so a customer can know a matching pair of `state` and key.
What protects other people is that nobody can put that key in their browser. The cookie's name has no `__Host-` prefix, so a site on a
sibling subdomain, or a script on the app's own host, could set a cookie with this name. The Caddyfile also serves a second tool
under `/mmwss` on the app's host. I found no place in Callora that lets a customer set a cookie.

*Fix:* use the `__Host-` prefix when the app runs on https. It needs `Path=/`, so the cookie then goes with every request to the app.

### 2. Low: a `state` can be used again while it is valid
`shared/src/oauthConnect.ts:51`, `services/crm-service/src/routes/ghlPublic.ts:52` (*Run*)

"Once only" is a request to the browser to remove the cookie; the server remembers nothing. The same `state` and key were accepted twice.
It takes the cookie itself and a fresh code from the vendor, so the risk is small.

*Fix:* none needed now. Change the comment to say that the browser forgets the key.

### 3. Low: no test covers the two server actions
`frontend/src/app/actions/ghl.ts:13`, `frontend/src/app/actions/call-config.ts:135` (*Run*)

I removed `keepConnectKey` from `startGhlConnect` in a copy. The key then goes to the page and no cookie is set, so every connection is
refused, yet all 28 tests in the two root files I ran passed. The calendar action has no test there either (*Read*).

*Fix:* a test that calls both actions with a stand-in answer, and checks the cookie and that only the address is returned.

### 4. Low: no test checks that the chosen calendar gets into the `state`
`services/calling-service/src/routes/callConfig.ts:495` (*Run*)

I left `provider` out of `startConnection` in a copy. All 47 tests I ran in calling-service passed, but every Outlook connection would be
finished as Google. The callback's own use of the provider is tested.

*Fix:* start with `OUTLOOK` through the route and check the provider in the `state`.

### 5. Note: GoHighLevel can't be connected in production yet
`services/crm-service/src/services/ghlClient.ts:19` (*Read*)

This is CAL-239, not new: `core` has no public address, so the way back points to `localhost`. The plan's condition (website and callbacks on
one host) therefore isn't met for GoHighLevel in `docker-compose.compact.yml`. It fails safely. Calendars have the right address there.

*Fix:* do CAL-239 first, then try each of the three connections once in a real browser.

## The questions

1. **Another browser, or a planted key.** A callback without the cookie, with another key, or with one for the other product is refused before any
   vendor request (*Run*). Only the two callbacks use the `state`. The page never gets the key. What is left is finding 1.
2. **The cookie.** All three products are asked to come back by a normal GET redirect (Microsoft explicitly with `response_mode=query`), and a `Lax` cookie
   is sent with those (*Read*). `HttpOnly`, no domain, callback's path only, 15 minutes, `Secure` when `NEXTAUTH_URL` is https. In development cookies ignore
   the port, so ports 3000 and 4000 share it if both use the name `localhost`; that gateway's callback is broken anyway (CAL-082).
3. **`finishConnection`.** The signature is checked before anything is parsed, both comparisons take constant time, and a missing secret or odd input
   gives "invalid" (*Run*). Text after a second dot is ignored, as before, and harmless. With two cookies of one name the first counts,
   so the worst case is a refusal, unless finding 1 applies.
4. **Leaks.** `keepConnectKey` returns the address only. The API helper and the routes don't log answers. Our logger hides the
   cookie header, and Sentry events leave out cookies and bodies (*Read*). The `state` holds only a hash of the key (*Run*).
5. **The merge.** Still 15 and 10 minutes, the same provider choice, and the closed-organisation check still comes before the token
   exchange. New: a `state` for one product is refused for the other. Connections under way during the deploy must be started again.
6. **Tests.** They prove the main claims; findings 3 and 4 are the gaps.

## Tests run

- `oauth-connect` and `email-size-route` 28, crm-service 38, calling-service 47 (two files each): all passed.
- `tenant-isolation` (66 requests, 45 routes) and `calling-isolation` (64 requests, 47 routes) on a real Postgres: passed.
- 22 deliberate mistakes, one at a time: 20 caught, 2 missed (findings 3 and 4).
- CI on #163: the frontend jobs passed; the backend, migration and restart jobs were still pending when I looked.

## Summary for Kavinda

Before this change, someone could send another person a link and have that person's GoHighLevel or calendar account connected to the wrong
customer. Now the connection only works in the browser that started it. I found no way around it in Callora's own code, and nothing that must
be fixed before merging once CI is green. Two small tests are worth adding, and a stricter cookie name would also protect against
other sites on the same domain. GoHighLevel still needs its public address set in production (CAL-239), and each
connection should be tried once in a real browser before go-live.

## After the review (main session)

Not rechecked by the reviewer.

- **1:** left. The prefix needs `Secure`, which development doesn't have, so the two services and the website would have to agree on two names, and a mistake refuses every
  connection. Whoever can run a script on the app's own host can do more than this already. Look at it again if another site gets a subdomain or a path of this host.
- **2:** the comments and the plan now say what happens.
- **3, 4:** fixed. Both actions are tested, and the calling isolation check reads the provider from the link.
- **5:** known (CAL-239).
