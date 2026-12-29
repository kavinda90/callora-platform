# CAL-123: error reports from the browser, and from production at all

**Problem.** An error in a customer's browser is never reported. `sentry.client.config.ts` was loaded by nothing, and it read its address
(`NEXT_PUBLIC_SENTRY_DSN`) at build time, while the image is built without it. Also, no production compose file passed `SENTRY_DSN` on, so the
backend and the website's server would have reported nothing either, although the guide says to set it.

## What changes

- Both production compose files pass `SENTRY_DSN` to every program. Empty means no reports, as today.
- `ErrorReports` (a server component) reads the address on each request and hands it to `StartErrorReports`, which starts Sentry in the
  browser. It is in the dashboard, the admin pages and the onboarding.
- Errors only: no page views, sessions or timings. The filter of CAL-114 is used, as on the server.
- The error page no longer says that our team has been notified: without `SENTRY_DSN` that isn't true.
- One setting for everything: `NEXT_PUBLIC_SENTRY_DSN` is gone.

## Not in this change

- Public pages (homepage, prices, sign-in, sign-up) are made at build time or open before a login: their browser errors aren't reported.
- An error before the page's scripts have started.
- Readable names in the reports (source maps): needs a Sentry login in the build.
- Switching it on: the owner's decision, after the privacy policy names Sentry.
