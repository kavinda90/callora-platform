# CAL-249 security review: isolation check for calling-service

**Verdict: PASS WITH NOTES**

Branch `cal-249-calling-isolation`, commit 1a06560 only, reviewed 2026-12-27. No product code changed. No new way was found for a
customer to reach another's rows through a signed-in route of calling-service. Findings 1 and 2 are best fixed in this PR.
*Run* = tried in a throwaway copy with a private Postgres 17. *Read* = by reading only.

## Findings

### 1. Medium: `middlewareOn` allows a path, not a handler
`tests/integration/_isolation.mjs:88-89`, `tests/integration/calling-isolation.check.mjs:190`

A second handler that answers with every customer's prices, added on `/api/vapi`, passed. *Run.* The three handlers there today are
harmless: the sign-in, the text for blocked customers and the refusal of the transcript search (*Read*). But whatever is added to these
paths later is accepted too, and `/api/vapi` is a wide one. Also:
- A handler without any path isn't noticed either, in the app or in a router. *Run*, both. This gap is older than this commit, and the
  comment on `routesOf` ("fails on a handler that it can't list") promises more than it does.
- An entry whose path has no handler any more passes. *Run.*

*Fix:* give the number of handlers expected on each path, and fail if it differs, also when it is 0. For handlers without a path, compare
their number per app and router too, or at least correct the comment. Not tried.

### 2. Low: changing an own row with B's organisation in the body isn't tested
`tests/integration/calling-isolation.check.mjs:19`

The five changes under `call-config` (hours, prices, escalation, prompts, numbers) are only tried on B's rows, which ends with 404. If the
fields that aren't expected were no longer dropped, four of them would move A's row to B, and the check passes. *Run.* Today
`validateBody` drops them, and the change of a number writes its own organisation last (*Read*).
*Fix:* the same request on A's own row with B's organisation in the body, 200 expected. *Run* for prices: it catches the mistake and passes
without it.

### 3. Low: what happens during and after a call isn't covered
`services/calling-service/src/services/callTools.ts`, `promptShadow.ts`, `callClaim.ts`

These pass if the organisation is taken out (*Run*, one at a time); the real code is right (*Read*):
- The assistant's tools during a call, tried with the price list. Opening hours, the escalation number and bookings work the same way. They
  are only reached through the webhook, which is listed as elsewhere, and the test named there checks the signature, not whose data is used.
  No unit test found here checks it for prices either. For customers this matters most: the answer is read to a prospect.
- The calls that a prompt comparison reads. The check stops at 429 before that.
- The search for a running demo call to the same number. B has no running one, so nothing could show.

*Fix:* a signed webhook request for a call of A's and one of B's, for each tool. An open demo claim for B. Can be a backlog item. Not tried.

### 4. Low: internal routes without a token aren't tested, and three comments aren't quite right
- `ELSEWHERE`, internal routes: "the caller names the organisation" isn't true for the two pool routes, which name none (Callora's own
  numbers). What protects all seven is the internal token. With that check switched off this check passes (*Run*), and I found no
  other test in which calling-service refuses a request without the token: `tests/internal-token.test.ts` looks at the senders only.
  *Fix:* a case that sends each internal route without the token and expects 401. Not tried. That the token is optional is CAL-082.
- `ELSEWHERE`, calendar callback: true, but it names no test. `oauthCallbackXss.test.ts` covers a missing, changed and expired state, and that
  the connection goes to the organisation in it. *Read.* That the state isn't tied to the browser that started is known: CAL-084.
- The new demo call is refused with 409 because no caller's instructions are set, not because of the missing plan. *Run.* The case still
  proves what it says, as the lead is stored before.

### 5. Info: rows left behind
One `KeyAccessLog` row, which names no customer, as with the lead check. Nothing after a crash in the seed. *Run*, all tables counted.

## The questions

1. **`middlewareOn`:** nothing is hidden today; it is too wide for later. See 1. A handler on a path that isn't listed fails, also in a
   nested router's path, and so does the sync without its sign-in. *Run* (the nested path: *Read*).
2. **The reasons for `ELSEWHERE`:** the routes do belong there. See 4 for the wording and 3 for the webhook.
3. **Leaks that the check can't see:** none found that is new. *Read:* all routes, the internal ones, the webhook with its tools, call results,
   signals, prompts, numbers and calendars. Known and still open: old wrong links in `callTools.ts` and `promptShadow.ts`, and a number ID that we have no
   record of (both CAL-120), and the calendar state (CAL-084). Numbers of the shared pool are recognised as someone else's, because each has
   an organisation of its own.
4. **Answers before the ownership check:** only the transcript search, 409 for everyone, and the file says so. The 429 of a prompt
   comparison and the 409 of a number come after it, and A gets 404 for the same request. For a demo call, 400 is also the answer for
   a bad id, but B gets 202 with the same body, and a different answer for a taken id fails the check. *Run.*

The four second checks in `demo.ts` that can be removed unnoticed are no gap: `demoLead` decides before them, and the check fails without
its filter (from the author's own runs, not repeated).

## Tests run

All four checks passed on the branch. Unit and root tests were not run.

## Summary for Kavinda

One customer can't reach another's call settings, numbers, demo calls or opt-out lists through the signed-in pages of calling-service,
and the new check proves it on a real database without calling anyone. Two things should be tightened now: the exception for helper code
on three paths would also let through code that shows data, and nobody tests a change that names another customer in its body. What
the assistant looks up during a live call isn't tested between customers yet; the code is right, but it deserves its own check.

## After the review (main session)

Not rechecked by the reviewer.

- 1: the check now has the number of handlers for each path and fails on any difference. Handlers without a path are still not noticed; in the backlog under CAL-249.
- 2: all five call settings have a case that changes an own row and names another organisation.
- 3: in the backlog under CAL-249.
- 4: every internal route of calling-service must answer 401 without the token and with a wrong one. The other services
  don't check it themselves; the bundles do in production (CAL-082). The comments are corrected.
