# CAL-114 — security review

Branch `cal-114-sentry-scrub` vs `origin/main` (HEAD 9acb644, code 57a93a5). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-114-sentry-private-data.md`. Origin: `docs/reviews/CAL-092-security.md` finding 5.

**Verdict:** PASS WITH NOTES

The leak that caused this item is closed: no login token, cookie, body, query string, breadcrumb, user or extra data reached the local Sentry stand-in, from errors or sampled requests. The branch only reduces what is sent.
Criterion 1 is not fully met: the standalone gateway still sends IP addresses (finding 1). Phone numbers and email addresses in URL paths also still leave (finding 2). No compose file sets `SENTRY_DSN`, so nothing leaks today. Fix 1 and 2 before Sentry is switched on.

## Verified by running
Backend: the branch's gateway `initSentry` and error handler with `@sentry/node` 8.55.2. Frontend: the filter with the server SDK of `@sentry/nextjs` 10.50.0, outside Next. All traffic went to local servers.

| Check | Result |
|---|---|
| Error and sampled request with a token in the query, `Authorization`, cookie and a password in the body | None in the events or their envelope headers (both SDKs) |
| Outgoing calls with a key in the query, a token header, or a login in the URL | None in the spans |
| Thrown object with a password, error with extra properties | Only the key names are sent, not the values |
| `Error.cause` | Its message is sent, like every error message (known, in the plan) |
| Frontend: user, extra, breadcrumbs, cookies, body, IP, `captureRequestError` | None sent |
| Frontend logs | Off, nothing sent |
| The three copies of `sentryScrub.ts` | Byte-identical |
| All five `Sentry.init` calls in the repo | Use the filter for errors and transactions; the three frontend ones also for spans |

**What can be sent, and what filters it** (by reading, except where the table above covers it):

| Kind | Filtered? |
|---|---|
| Errors, transactions | Yes |
| Standalone spans | Frontend yes (run). Backend has no `beforeSendSpan`; nothing in the backend sends them |
| Sessions, client reports | No hook. They hold release, environment, counts and, in a browser, the user agent |
| Check-ins, feedback, metrics, attachments, profiles, replay | No hook in our setup, and nothing in the repo uses them. Feedback would pass unfiltered |
| Envelope headers (trace details) | No hook: see finding 3 |

Local variables in stack frames are off by default in both SDKs and no setup turns them on. The source lines around an error are our own code. Server name, release, SDK data and module names hold no customer data.

**If the filter throws.** The SDK then drops the event but sends a new one about the failure, unfiltered: with a filter that always throws, user, extra and breadcrumbs left (run, SDK 10.50.0; SDK 8 has the same bypass in `baseclient.js`, by reading). I found no event that makes this filter throw. As a precaution, wrap it in `try` and return `null` on failure.

## Findings
**1. Medium: the standalone gateway sends customers' IP addresses.** Confirmed by running the real limiter. `shared/src/observability/sentryScrub.ts:47` (and both copies) keeps a span's description and only cuts it at `?` or `#`. For Redis the description is the command with its key, and
`services/api-gateway/src/middleware/rateLimitIp.ts:39` puts the IP in the key. A sampled `POST /api/auth/forgot-password` sent `incr ratelimit:ip:203.0.113.77:forgot-password:499508`; signup uses the same limiter.
The compact production setup runs `edge` instead, which doesn't use this limiter. The new tests miss it because the fixture uses no Redis. Fix: keep the description only for known kinds of span (`http.*`, `*.express`), and send just the first word for `db`.

**2. Medium: phone numbers and email addresses in URL paths are sent.** Confirmed by running with the same path shapes. The path is kept in `request.url` (`sentryScrub.ts:56`), the `path` tag (`shared/src/observability/sentry.ts:81`, `:100`; `services/api-gateway/src/observability.ts:111`) and the description of outgoing calls (`sentryScrub.ts:47`). Real cases:
- `DELETE /api/platform/dnc/:phone` (`services/platform-service/src/routes/dnc.ts:69`): if it fails or is sampled, Sentry gets the number of someone who asked not to be called.
- `services/calling-service/src/services/calendarSync.ts:322`: the Google calendar ID is in the path. It is `primary` by default, but Google's other IDs are email addresses.
- Cold-email click and open links carry their signature in the path (`services/notification-service/src/lib/coldEmailRender.ts:103`, `:110`). It only allows a false click or open.

I found no login, reset, invitation or unsubscribe token in a path: those are in the query, which is removed. Fix: in the filter, replace path segments that contain `@` or `%40`, or look like a phone number, in the URL, the tag, the transaction and the descriptions.

**3. Low, older: every vendor gets Sentry's trace headers, with the raw path of the request.** Confirmed by running. No setup limits `tracePropagationTargets`, so each outgoing call carries `baggage` with the environment, Sentry's public key and, for sampled requests, the path: `sentry-transaction=POST /dnc/%2B15559998888`.
Any vendor called during a request sees internal record IDs. The same unfiltered name is in the envelope header sent to Sentry. The query string was not in it. Fix: `tracePropagationTargets: []` in the backend, or only our own service addresses.

**4. Low, older: a stranger can force sampling.** Confirmed by running with the sample rate at 0: a request with the header `sentry-trace: <id>-<id>-1` was still sent as a transaction, and its `baggage` was passed on to the vendor. Anyone could use up the Sentry quota, so that real errors are lost. Fix: a `tracesSampler` that ignores the caller's
decision, or remove both headers at the edge.

**5. Low: unknown fields at the top of an event or span are kept.** Confirmed by running. Criterion 2 says they are dropped, but `sentryScrub.ts:52-71` deletes three known names and passes the rest: `later`, any tag, `logentry`, `threads`, stack-frame `vars`, and a span's `links` with their attributes. Nothing puts private data there today, but an SDK update
or a new `setTag` could. Fix: build the event and the span from a list of allowed fields, as already done for `request` and `contexts`, and allow only the tags `request_id` and `path`.

**6. Low, older, not security: the browser never starts Sentry.** By reading. `frontend/next.config.ts` doesn't use `withSentryConfig`, and only that loads `sentry.client.config.ts`. The `captureException` calls in `app/error.tsx` and `global-error.tsx` do nothing, so browser errors go unreported. The filter is ready for when it is loaded, but is untested in a browser.

## Related
**CAL-117 is not worse than known, and is inactive in the gateway today.** Its `startOtel` stops with `[otel] disabled: Resource is not a constructor`. `shared/src/observability/otel.ts` has the same call, by reading. Fixing that error would switch the unfiltered traces on, so CAL-117 must come first or with it.

## Not checked
- Browser and edge setups by running, or the frontend inside a real Next server.
- The compact bundles as whole processes, and sessions on the wire.
- What Sentry itself adds on arrival, such as the sender's IP address. That is a setting in the Sentry project.

## Summary for the human
This change does what it was made for: passwords, login tokens, cookies and query strings no longer reach Sentry, and it is safe to merge. Two gaps remain before Sentry is switched on: customers' IP addresses from the standalone gateway, and phone numbers or email addresses that are part of a web address. Both are small changes to the same filter.
The other notes are minor or older than this branch.

## After the review (main session)

Fixed before merge in all three copies: 1 (only the first word of a database command), 2 (phone numbers and email addresses in paths are masked), 3 (no trace headers to anyone we call, and the raw path is removed from the envelope header), 4 (a fixed sample rate, whatever the caller asks for), 5 (events and tags are allow-lists; local variables and links are dropped) and the precaution (an event that can't be filtered is dropped). The process tests check 2, 3 and 4 with the real SDK. Finding 6 is CAL-123.
