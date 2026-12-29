# CAL-123, security review: error reports from the browser

**Verdict: PASS WITH NOTES.** It can be merged: `SENTRY_DSN` is empty by default, and then nothing starts or is sent. Fix finding 1 now, as it is small and this branch makes it possible. Fix finding 2 before `SENTRY_DSN` is set in production.

Branch `cal-123-browser-errors`, commit f9176d7, reviewed 2026-12-29 against `origin/main`. Plan: `docs/plans/CAL-123-browser-errors.md`.
Checked by reading, and by running the branch's `StartErrorReports` with `@sentry/nextjs` 10.50.0 in headless Chromium against a local stand-in for Sentry. Two backend apps in one process were tried in the same way, and the database library's error texts on a temporary Postgres. The suites were not rerun. Not run: a real Next server, the three production programs as a whole, Safari and Firefox. No off-limits file is changed.

## 1. What leaves the browser

| Tried | What was sent |
|---|---|
| Page address with an email address, a query and a part after `#` | In `request.url`: the address masked, the rest removed. **In a stack frame: everything**, finding 1 |
| Error with a cause | Both messages and stacks |
| Rejection with an object | Only the names of its fields |
| Rejection or `throw` with a text | The text |
| Error with extra properties, a console line, a request with a query | Nothing of these |
| Unreadable JSON | The browser's message, which quotes about ten characters of it |
| Envelope headers | Event and trace id, environment, SDK version, Sentry's public key. No path |
| Page hidden without an error | Nothing: no sessions, page views or timings |

- **Also sent:** language and time zone. Sentry sees the IP address and browser like any website; the event asks it not to store the IP address (`infer_ip: never`).
- **Client reports** hold only counts and reasons, by reading.
- **Messages:** I found no place in the website where an uncaught error quotes a customer's data. The one that quotes a whole answer (`campaigns/new/page.tsx:80`) is caught. In production, Next replaces the text of errors from the server.
- **Tokens:** the invitation, reset and verify pages don't start Sentry, and their links load the page anew. Ids in paths are sent, as decided in CAL-114.
- **Storage:** Sentry sets no cookie and stores nothing in the browser in this setup, by reading.

## 2. Operators' pages

It is right to report from there. Stored keys never reach the browser. A key that is being typed is only in the form's state, and no error quotes it. Lists come from the server and aren't in errors. The exception is the search on the do-not-call page: finding 1.

## 3. The backend

- **Filter:** it is in use in every place that starts Sentry. In the try, no token, cookie, header, query or body was sent.
- **Error messages** are sent as they are. The CAL-114 plan says so, but until now it had no effect in production: finding 2.
- **One client for several apps** is safe. Two requests at the same time each kept their own request id and path. Only the name is wrong: finding 3.
- **Vendors** get no trace headers.

## 4. `SENTRY_DSN` empty

By reading: `ErrorReports` gives nothing back, so the page holds no address and `init` isn't called. The website's server, its edge setup and the backend each check for it too.

## 5. Rendering

- **Start:** the initialiser runs while the page is built up in the browser, before the parts after it, and not on the server. `getClient()` stops a second start.
- **Static pages:** the three places read the session or a cookie, so they are rendered on each request. The address isn't stored in a shared page. Pages made at build time don't contain it.
- **Who sees it:** signed-in users, and anyone who sends any operator cookie, because the admin layout only checks that there is one. That is harmless: the address is public by design and only allows sending. Someone could use up the quota with it, so set a rate limit for the key in Sentry.

## Findings

### 1. Medium, best fixed now: the page's full address can leave in a stack frame
`frontend/src/lib/sentryScrub.ts:108-112`, and the same lines in both copies

The filter removes only the local variables from a frame, not the query in its file name. If an error comes from the page itself rather than a script file, or has no stack, Sentry's library uses the page's full address as the file name. Confirmed by running: the query, the part after `#` and an email address in the path were sent.
Our own code is in script files, so this is rare, but browser extensions and injected scripts cause such errors. Two searches put private data in the address: the do-not-call list (`frontend/src/app/admin/dnc/page.tsx:47`, a phone number) and the contacts (`frontend/src/app/(dashboard)/contacts/page.tsx:56`, a name, number or email address).
*Fix:* clean `filename` and `abs_path` of each frame in all three copies: cut at `?` and `#`, and mask as in other addresses. Don't mask folders that start with `@`, or backend frames from packages like `@sentry` lose their names. Add a test.

### 2. Medium, older, before `SENTRY_DSN` is set: database errors can quote customers' data
`shared/src/observability/sentry.ts:113`

When a query is refused because a value is missing or has the wrong type, Prisma's message holds the whole query with its values. Confirmed by running: a made-up email address and password hash were in the text. If a route doesn't catch it, the message goes to Sentry. Our logs leave such texts out for this reason (CAL-221). I found no route that does this today; it needs a bug, which is when reports are sent.
*Fix:* in the filter, replace the message of errors whose type starts with `PrismaClient`, and the top-level `message`, by a fixed text. The type and stack stay. Until then, name this step in the checklist.

### 3. Low, older: reports name the wrong service
`shared/src/observability/sentry.ts:25`, `:37`

Only the first app in a process starts Sentry, and its name is used for all. Confirmed by running: an error in the second app arrived under the name of the first. So everything in `core` would be "campaign-service". The path and stack still show the right place.
*Fix:* set the allowed tag `service` for each request.

### 4. Low: two documented settings do nothing in production, and the texts leave out timings
`docker-compose.compact.yml:77`, `docker-compose.tiny.yml:62`, `README.md:75`

The production example file offers `SENTRY_RELEASE` and `SENTRY_TRACES_SAMPLE_RATE`, but neither compose file passes them on. So the code's own rates apply: 5% of requests in the backend and 10% in the website's server are meant to be sent as timings, filtered. "Error reports" doesn't say that, and nobody can switch it off without changing a file. My try with two apps sent no timings even at 100%; the website's server was not tried.
*Fix:* pass both on, with a rate of 0 by default, or remove them from the example.

### 5. Low: the small setup needs one more step
`docker-compose.tiny.yml:62`, `docs/ops/CLIENT_ONBOARDING_CHECKLIST.md:70`

There the website runs elsewhere, so the setting in the server's file doesn't reach it. The checklist says it covers the website.
*Fix:* add half a sentence: with the small setup, set it at the website's host too.

The other texts are true: which programs get the setting, that a report goes straight to Sentry, and that the privacy policy must name Sentry first. It doesn't yet.

## Summary for the human

Merging this sends nothing, because the setting is empty. Once it is set, browsers report errors without passwords, tokens, cookies or what was typed. One gap is new: in rare cases the full page address is sent, which can hold a phone number or name from a search. It is a small fix, best made before merging. Before you switch reports on, also stop database error texts from being sent, name Sentry in the privacy policy, and switch off the storing of IP addresses in Sentry.

## After the review (main session)

Not rechecked by the reviewer. All five findings are fixed: addresses in stack frames are cut and masked, the text of database errors is
replaced, each report names its service, both settings are passed on (timings are off unless `SENTRY_TRACES_SAMPLE_RATE` is set), and the
checklist names the small setup's extra step.
