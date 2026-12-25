# CAL-080 — security review

Branch `cal-080-callback-xss` vs `origin/main` (65ea5df..bae348e; fix fb44eda, tests ff4ee94). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-080-callback-xss.md`. Origin: `docs/reviews/CAL-068-security.md` finding 2.

**Verdict:** PASS WITH NOTES

Neither callback puts anything from the link or the vendor in its response any more. The three notes are Low and don't block the merge.

## Verified independently
- **Real processes.** Clean build in a scratch copy, then `core`, `io` and `edge` on my own ports with dummy settings, scratch Redis and Postgres 17, and outside connections blocked. The two token
  exchanges were faked in the process. All stopped by PID.
- **Crafted links.** 24 query forms per callback through `edge`: script tag, repeated, nested, `error[toString]`, `error[__proto__]`, script as a key, empty, bad percent-encoding, CRLF, UTF-7,
  NUL and 12,000 characters. Each got a fixed message as `text/plain; charset=utf-8`, with nothing echoed in body or headers.
- **Sniffing.** `nosniff` is present through `edge`, and the `Caddyfile` adds it too. `core` and `io` don't set it when called directly, but they aren't public, and a fixed message leaves nothing to sniff.
- **Valid flow.** With a real database, both saved the connection for the organisation in the signed `state`, although the query and a header named another one. Both redirected
  to the same address as before. An extra `redirect=` parameter was ignored.
- **Crash from CAL-068 finding 1.** A repeated or nested `state` now gets 400, and both processes stay up.
- **Logs.** A vendor refusal logged `ghl_token_exchange_400`. No code, token, client secret, vendor text or script appeared in any log.
- **Tests.** `npm run test:all`: 11/11 workspaces, 1374 tests. No `.skip`, `.only`, `.fails` or `.todo` in the new files.
- **Scope.** No migration, `shared/`, dependency, frontend or CLAUDE.md §7 file changed.

## The claim that no other route sends request input as HTML
It holds for unescaped input. I searched every response in `services/`, `bundles/` and `frontend/src`, and ran the ones marked (run).
- **Express 404 and error pages (run).** They do show the path, or the `Origin` header, as HTML. Both are escaped, with `default-src 'none'` and `nosniff`, so they are safe.
- **Stripe webhook (run).** `Webhook Error:` is sent as `text/html`, but Stripe's messages are fixed text. A link can't send that request either.
- **Proxy error page (run).** See finding 2.
- **Redirects.** Unsubscribe goes to a fixed address (run). The cold-email click redirect allows only http(s), but any site: known, CAL-057.
- **Frontend (read).** `dangerouslySetInnerHTML` is used three times, on constants. Links use fixed paths or ids, so no `javascript:` address can get in. Redirects off the site use
  addresses from our API (Stripe, Google, Microsoft, HighLevel). The email preview frame is sandboxed without scripts.

## Findings
**1. Low: every database failure is logged as `unknown`.** `services/crm-service/src/routes/ghlPublic.ts:29` and `services/calling-service/src/routes/callConfig.ts:33`. Prisma messages start with a
newline, so the pattern never matches. In my run a stopped database gave only `reason: "unknown"`, so support can't tell an outage from a bug. It is not a leak, and the calendar callback logged nothing before.
Fix, any time: also log `err.name` and Prisma's `code` (such as `P2002`), which hold no data.

**2. Low (pre-existing): the proxy's error page repeats the raw path.** `bundles/edge/src/index.ts:258` sets no error handler. With `io` stopped, `/api/calendar-oauth/<script>…` came back unescaped in a 504 with no
content type. Only `nosniff`, and browsers encoding `<` in addresses, stop it from running. During an outage this also covers both callbacks. Fix with CAL-022: a fixed JSON error, on the Stripe proxy as well.

**3. Low (backlog wording, 65ea5df).** The rest matches the reviews, and the code references I checked are right. Three corrections:
- **CAL-028** credits the CAL-067 and CAL-068 reviews, but HighLevel's 2026-12-21 key change and `X-GHL-Signature-Kid` are in no plan or review on any local branch. Add the source.
- **CAL-028** says only "check the body is a buffer". CAL-068 finding 3 is High: once the webhook is exposed and its secret is set, one unsigned request crashes the process. Say so.
- **CAL-067** still names the deleted `/api/ghl-embed/resolve` route as its example and says CAL-068 will validate `locationId`. Use another example.

## Not verified
- A real browser, Caddy, Docker, the live server, and the real Google, Microsoft and HighLevel services.
- The Outlook flow in the real run (qa's tests cover it). The frontend was read, not built. I did not repeat qa's mutation tests.

## Summary for the human
CAL-080 is safe to merge. A crafted link to either connection page now gets a short fixed message, and nothing from the link, the vendor or the database reaches the page or the log. Connecting an account
still works as before, for the right organisation. I found no other place where a link can run a script on your domain. The three notes are small: a clearer reason in the log when the database fails, a
fixed error page in the proxy (add it to CAL-022), and three wording fixes in the backlog.
