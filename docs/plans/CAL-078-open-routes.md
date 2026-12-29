# CAL-078: no route is open by mistake

**Problem.** `tests/tenant-auth-guard.test.ts` checks every service's login check, but not whether each route uses it. A route mounted
without one would go unnoticed.

## What changes (tests only)

- `tests/open-routes.test.ts` loads the three programs that run in production (edge, core, io), reads their routes from Express, and calls
  each one without a login and with one that was ended. Each must
  answer 401 or 403, in the words of a login check, without touching the database. Operators' and
  internal routes are also called with a customer's current login.
- The routes that are open on purpose are listed with the reason. A new open route fails the test, and so does a listed one that is closed.
- What edge passes on to core and io goes to a stand-in; their own routes are called directly.
- `tests/tenant-auth-guard.test.ts` now also reads `shared/src`.

**Result:** 29 open routes, each on purpose. Taking a login check away was noticed in contacts, call sync, the operators' queue page and the
internal gates of core and edge. In io a second check in calling-service answers too, so taking the first away opens nothing.

## Not covered

- That a listed route asks for its proof: each has its own test. A wrong Zapier token had none; now it has.
- The website itself, with its sign-in routes and Server Actions.
- A plain function on every path. For one on a path, four requests are tried, and "nothing here" (404) is accepted.
- A route that only checks the login later, after an input check, is reported as open; that is wanted.
- Which customer's rows a route returns (the isolation checks), and which role it needs.
- The single services' development set-up, where only calling-service checks the internal token.
