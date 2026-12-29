# CAL-078, security review: no route is open by mistake

**Verdict: PASS WITH NOTES.** I found no route that is open by mistake. The 26 listed routes are open for a true reason, and none of them does or gives away something that needs a proof it doesn't check. The test finds the likely mistake, a route added without a login check. Fix finding 1 before the merge, as it is one line; the rest can follow.

Branch `cal-078-open-routes`, commit c2ef927, reviewed 2026-12-29 against `origin/main` (2eb01e8). Tests and documents only; no production code or off-limits file is changed.
Checked by reading the code of the 26 routes, and by breaking routes on purpose in a temporary copy and running the test there. The other suites were not rerun. No `.env` file was opened.

## 1. The open routes

| Routes | Is the reason true? |
|---|---|
| `/metrics` and `/health` in the three programs (6) | Yes. Caddy sends only `/api/*` to `edge`; in production `edge` listens only on the server itself and `core` and `io` only inside Docker's network. The frontend passes nothing on to them |
| `/api/status` | Yes. It also shows how long each program took to answer. No addresses or customer data |
| Sign-up, forgot password, resend verification, operators' login (4) | Yes. Each has its own limit. Sign-up says when an address already has an account; that is older and was noted in the CAL-162 review |
| Verify address, reset password, the two for invitations (4) | Yes. The random key is compared as a hash and expires. Verifying also asks for the password |
| Unsubscribe (2) | Yes, a signed token. A login's token doesn't work here, and this token is no login |
| Open and click tracking (2) | Yes. Without the right signature an open is not counted, and a click isn't counted or forwarded |
| Stripe and the two of Resend (3) | Yes, checked on the raw body before anything is read or saved. The two of Resend can't work in `io` yet, because the body is parsed first; they refuse everything (CAL-030) |
| The two callbacks for connecting an account | Yes. The state is signed, expires, names the kind of connection and is tied to the browser. Nothing from the address is shown |
| Zapier (2) | Yes. The token is looked up first, and the change is made only for that customer |

## 2. What the test sees

| Tried in the copy | Noticed? |
|---|---|
| A new open route, also one on a list of paths | Yes |
| An operators' route under `/api/platform` that accepts a customer's login | Yes |
| Vapi's webhook without its signature check | Yes |
| The same for the operators' cold email routes | **No**: finding 1 |
| Stripe's or Resend's signature check, or Zapier's token check, taken away | **No**: finding 2 |
| An open route that answers 403 to an empty request | **No**: finding 3 |
| A customer's login in the test that isn't valid | **No**: finding 4 |
| A plain function instead of a route | **No**: finding 5 |

- **404:** accepted only for the addresses the test makes up for a function on a path, not for real routes with an id. Today only one gets it, `/api/me/x1` in `edge`, and rightly: there is no such route.
- **The two handlers on lists of paths** are `edge`'s two limits. A third one makes the test fail.
- **The stand-in for `@callora/shared`** uses the real session check, internal token check and state check. An ended login is refused because it was ended.
- **All other refusals** (346 routes) come from a login, operator, internal token or admin token check, or from the stand-in for `core` and `io`, except the three in finding 3.

## 3. What edge passes on

Covered. `core` and `io` serve the same routes whether the request comes through `edge` or directly, and all of them are called directly. No service trusts the user or organisation headers that `edge` adds; each checks the login again. I also sent `edge` addresses with `..`, encoded and doubled slashes: they were passed on as they were or with their slashes tidied, still under `/api/`, and Express doesn't resolve the dots.
If `edge` loses its own login check for a path, the test doesn't notice, but nothing opens: `core` or `io` still refuses.

## 4. The change to `tests/tenant-auth-guard.test.ts`

Correct. In the copy, a new file in `shared/src` that uses the JWT library or reads the login header made it fail. The two new allowed files are the shared check and the file that exports it. Leaving out the generated Prisma client is right. New code inside an allowed file still needs a human look, as before.

## Findings

**1. Medium: the operators' cold email routes aren't tried with a customer's login.** `tests/open-routes.test.ts:183`
The filter takes `/internal/` and `/api/platform/`. The routes under `/api/cold-email/admin/` are for operators too: they change the shared sending domains.
*What goes wrong:* someone replaces their check with the normal customer login, for example when moving them to the operators' login. Every customer could then change the shared domains. In the copy, all three tests stayed green.
*Fix:* add `api\/cold-email\/admin` to the filter. The routes themselves are right today.

**2. Low: for a listed route, only being open is checked, not the reason.** `tests/open-routes.test.ts:174`
With the check of Stripe, Resend or Zapier removed, the test stays green. The two of Resend even answer 500 here, because the test has no secret for them, so their signature check is never reached.
Stripe, Resend, tracking and the callbacks have their own tests for this. For Zapier I found only one with the token of a customer that is being deleted.
*Fix:* say in the comment that the reasons were checked by reading. At least compare that no listed route except sign-up and the like touches the database without its proof, and add a wrong Zapier token to crm-service's tests.

**3. Low: "every open route is listed" isn't quite true.** `tests/open-routes.test.ts:4`, `:153`, `docs/plans/CAL-078-open-routes.md`
Three routes are open on purpose but not listed, because they answer 401 to an empty request: the customers' login, Vapi's webhook and GoHighLevel's webhook. They are right. But a new route that is open and answers 401 or 403 only because something is missing would also go unnoticed.
*Fix:* keep these three in a second list, and expect every other refusal to have one of the known texts of the login checks.

**4. Low: nothing shows that the customer's login in the test works.** `tests/open-routes.test.ts:98`, `:180`
I made it invalid: all tests stayed green, and the third then proves nothing. Today it does work.
*Fix:* first expect that it opens one ordinary route, such as `GET /api/contacts` in `core`.

**5. Low: plain functions are hardly tried.** `tests/open-routes.test.ts:87-90`
A function on a path gets one GET to a made-up address below it. One without a path isn't tried at all. In the copy, an open function of each kind went unnoticed. None exists today: I read all of them.
*Fix:* also try the path itself and POST. For functions without a path, compare their number per program, or name it under "Not covered".

**6. Low: wording.** `docs/plans/CAL-078-open-routes.md`
The plan says that each route must answer 401 or 403; 404 is accepted too, as described above. The frontend, with its own sign-in routes and Server Actions, is a fourth program in production and isn't covered. Say both.

## Summary for the human

No route of the three backend programs is open by mistake, and from now on a new one that is will make the tests fail. Before the merge, add the operators' cold email routes to the check with a customer's login. The other notes are about what the test can't see: it proves that a listed route is open, not that its signature or token is checked, and it can be misled by a route that refuses for another reason. Nothing here changes how Callora runs.

## After the review (main session)

Not rechecked by the reviewer. All six findings are fixed or named in the plan: operators' cold-email routes are tried with a customer's
login, only the words of a login check count as a refusal (so three more routes are listed), the current login must work first, handlers on
a path get four requests, and a wrong Zapier token is tested in crm-service.
