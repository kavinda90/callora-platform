# CAL-206 security review: an unsubscribe is never refused or lost

Branch `cal-206-unsubscribe-limit`, commit 19654cd against origin/main. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** FAIL (block) until finding 1 is fixed. The fix is two lines and was tried. The rest can follow.

*Run* means I ran it on loopback, in a temporary copy: the real edge in front of the real io app, with a fake database. *Read* means by
reading only. I didn't run the new page in a browser.

## Before merging

### 1. High: requests without a login can keep io busy
`bundles/edge/src/index.ts:304-306` and `services/api-gateway/src/index.ts:231-233`, with the parsers at `bundles/io/src/index.ts:63` and
`services/notification-service/src/app.ts:35`.
Until now edge read these bodies first, with its limit of 100 KB. Now they reach io's parser, which takes 5 MB and runs before the token is
checked. The link needs no body at all: the token is in the address.

*Run:* 100 requests, all within the new limit.

| Version | Time for 100 requests | Answer |
|---|---|---|
| main | 0.06 s | 413 at edge |
| this branch | 8.7 s, with io fully busy | 204 |
| this branch with the fix | 0.08 s | 204 |

The limit allows 6,000 a minute per address, far more than io can handle this way. io also takes the call reports (which can hold a spoken
opt-out), billing and all email. The details are with the main session.

*Fix:* answer the link before any parser. In `bundles/io/src/index.ts`, above `express.json`:
`app.use("/api/email", emailComplianceRouter)` (already exported by notification-service). In `services/notification-service/src/app.ts`,
move the existing line above `express.json`. *Run (io):* this also saves an unsubscribe whose body isn't valid JSON, which gets
400 today. Add a test for that with the real io app.

## Later

### 2. Low: a request with a foreign `Origin` is still refused (on main too)
`bundles/edge/src/index.ts:176-186`, `services/api-gateway/src/index.ts:115-127`. *Run:* GET and POST with another or a `null` origin get 403,
and nothing is saved. Mail providers' servers and a normal click send no `Origin`, so this concerns only mail programs that send
the request from a web page. *Fix:* register the two routes above `cors`. The signed token is the permission, not the origin.

### 3. Low: while io is down, the person sees a technical text (on main too)
`bundles/edge/src/index.ts:285-294`. *Run:* 504 with plain text that holds io's internal address and the person's own link; nothing is saved.
*Fix:* an `error` handler for this proxy: GET goes to `/unsubscribe/error`, POST gets 503 without details.

### 4. Low: the gateway accepts an unsubscribe token as a login (on main too)
`services/api-gateway/src/middleware/tenantAuth.ts:58-69`: any token with our signature passes, and `orgId` counts as the organisation.
*Run:* with such a token the standalone gateway reserved spending cap for the sender's organisation. Production uses edge, which has no such step,
and the services refused the token (401) on all six protected routes that I tried. *Fix:* answer 401 unless `userId` and `organizationId`
are both there, and drop the `orgId` fallback.

### 5. Low: the error page's second way isn't reliable yet
`frontend/src/app/unsubscribe/[result]/page.tsx:14`. It says to reply with "unsubscribe", but opt-outs in replies can be lost (CAL-181, *read*).
*Fix:* no change here; do CAL-181 before cold email is switched on, as planned.

### 6. Low: the "Unsubscribe" link in our own emails leads nowhere (on main too)
`services/notification-service/src/emails/_layout.ts:59` links to `/unsubscribe` and `/preferences`. *Read:* neither page exists; the new
one needs a result after it. Used by the welcome, trial, dunning and qualified-lead emails. *Fix:* a backlog row: a working link, or none.

## Answers

1. **Routes.** *Run:* GET, HEAD and POST, also with capitals or a slash at the end, meet the new limit only. A double slash inside
   the path works under the old limit of 120. A double slash at the start, encoded letters and PUT get 404; our links never look like that.
   HEAD unsubscribes too, as on main, so a program that only checks links can unsubscribe someone. That errs on the safe side.
2. **Refused or lost.** *Run:* empty, form and multipart bodies are saved. A database error gives the error page or 500, never a false success.
   Links don't expire. *Read:* a closed organisation keeps its row, so its unsubscribes are saved as usual.
3. **`upsertSuppression`.** A complaint stays (*run*), and two at once end in one row for the organisation (*read*). The organisation comes from the signed
   token only. A global row needs an organisation removed from the database by hand: the app's own deletion keeps the row (*read*), so a
   customer can't cause one this way. This also settles CAL-034.
4. **Tokens.** *Run:* a login token is refused here. *Read:* the sign-in states of the calendar and GoHighLevel have another form, and platform tokens
   another secret. The other direction is finding 4.
5. **Page.** *Read:* the address only chooses between two fixed texts, anything else is 404, and it isn't indexed. The success text is true after a real
   unsubscribe: cold email and outreach check the list before sending, and customers can't remove such a row. Anyone can open the page
   directly; it then says so without anything having happened, which is harmless.
6. **Logs.** *Run:* the report of a database error holds its name, code and code lines, no address and no token. The warning about a missing
   organisation holds only the organisation's id. POST no longer returns the database's message.

Off-limits files: none changed. No secrets, migrations or new costs. The branch's own tests pass (5 and 13).

## Summary

The change does what it should: opens and clicks can no longer block an unsubscribe, complaints are kept, and people see a page that is
true. But it also removed the only small limit on what a stranger can make io read, so a few requests could slow down calls, billing
and email for everyone. Answering the link before the parser closes that and makes the unsubscribe more reliable too. After that fix and
a short check, it can be merged; the other findings are small, and most of them are older than this branch.

## After the review (main session)
- **1 fixed as proposed,** in the io bundle and in notification-service: the unsubscribe routes come before the JSON parser and read no body.
- **2 fixed:** they also come before CORS, in `edge` and the gateway.
- **3 fixed for these links.** The same answer on all other proxies is filed in CAL-215.
- **4 fixed:** the gateway wants a user and an organisation in the token, and no longer reads `orgId`.
- **5** is CAL-181, the next item. **6** is filed as CAL-215. CAL-034 is closed.

## Re-review

Commit 7786296, 2026-12-26, same reviewer and method: the real edge and gateway in front of the real io app, fake database, loopback.

**Verdict:** PASS. Findings 1 to 4 are fixed (3 for these links), and I found nothing new that needs a change.

- **1 fixed.** *Run:* the same 100 requests through edge take 0.08 s instead of 8.7 s, all saved, and io answers others within 18 ms. The gateway:
  0.09 s. In notification-service's own app the branch's new test covers it (*run*).
- **2 fixed.** *Run:* a foreign or `null` origin is saved.
- **3 fixed for these links.** *Run:* GET and HEAD lead to our error page and POST gets an empty 503 when the service is away, cuts the connection
  or answers nonsense. If it dies in the middle of its answer, the client sees a cut answer. The other proxies are CAL-215.
- **4 fixed.** *Run:* an unsubscribe token gets 401 at edge and at the gateway.

What I looked for besides:

- **The earlier position.** *Run:* request id, security headers, the limit and the crash guard still apply. Metrics hold no token. For io, the
  CORS headers now come from io itself and allow only our own site.
- **Clients that hang up.** *Run:* 50 that left at once and 50 that never finished their body: every unsubscribe was saved, and no
  connection stayed open to edge, the gateway or io. No uncaught error in edge or the gateway.
- **Bodies.** *Run:* 1,500 requests at each entry with 26 bytes to 200 KB were all saved and answered with 204. From about 1 MB, some get 503 or a cut
  connection, nearly always after the unsubscribe was saved, and a few connections stay open for some seconds. Real one-click bodies have 26 bytes, so
  nothing needs to change.
- **Logins.** *Read:* both places that sign customer logins, the normal one and the support login, always include the user and the
  organisation, and nothing signs a login with `orgId`. *Run:* both kinds pass edge and reach the service's session check. API keys and `/api/me` don't
  use this check.

*Run:* the branch's tests for this route, the limits, origins, email size, login checks and the crash guard pass. All four changed packages typecheck.
