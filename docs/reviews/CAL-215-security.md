# CAL-215 security review: a plain answer during an outage

Branch `cal-215-own-email-links`, commit bdf35b9 against `cal-181-reply-optouts`. Reviewer: security-reviewer, 2026-12-26.
No separate plan: the backlog row and the commit describe it.

**Verdict:** PASS WITH NOTES. Nothing to fix before merging.

*Run* means on loopback, in a temporary copy, with the new listener on the real proxy library. *Read* means by reading only.

## Later

### 1. Low: nothing records why a proxy failed (on main too)
`shared/src/observability/crashGuard.ts:396` and its copy in the gateway. The listener ignores the error, and the proxy library logs nothing
unless it is given a logger. *Run:* three failures of different kinds, no log line. *Read:* only the 504 is counted, by route. So a refused
connection, a wrong host name and an invalid answer look the same. All of them are now 504; the library used 500 or 502 for some.
*Fix:* report the error's name and code with the app's own reporter, never its message or the path.

### 2. Low: the gateway's status page names our internal addresses (on main too)
`services/api-gateway/src/observability.ts:186`, `:193`, `:199`. *Read:* `/api/status` needs no login and returns `url` for every service,
during an outage and otherwise. Production uses edge, whose status has no addresses. *Fix:* leave `url` out of the answer.

## Answers

1. **Client hangs up.** *Run:* while waiting and in the middle of an upload: the listener isn't called, nothing is thrown, the process stays up.
2. **Answer has begun.** *Run:* the connection is cut, so a partial answer can't pass for a whole one. The library's own listener ended it normally.
3. **Upgrades and raw sockets.** No proxy has WebSockets on. *Run:* a request for an upgrade gets the plain 504. *Read:* a raw socket would be closed.
4. **Webhooks.** 504 is right: it says "not handled, send again". *Read:* Stripe and Resend send again after anything but a 2xx. Vapi does so only
   with the retries that `docs/ops/DEPLOY_PROD.md` step 3 switches on; those leave out 400 and 401, not 504. Our timer for lost reports is the
   second net. An event that was handled just before the connection broke comes twice; Stripe's are recorded by id. The raw body and the
   order of the routes are unchanged.
5. **Other outage answers.** Every proxy in edge and the gateway has a listener, and a test now requires one. The unsubscribe links keep their own
   from CAL-206. Finding 2 is the only answer left with an address.
6. **Payment reminders.** They need no unsubscribe link, and the new sentence is true: they go to an admin of the organisation.
   The other emails keep their dead links until CAL-217, so merge that soon after.

The two copies of `crashGuard.ts` are identical. Off-limits files: none changed. No secrets, migrations or new costs.
*Run:* all 1,515 root tests pass, on the CAL-217 branch, which contains this one.

## Summary

During an outage people and programs now get a short, neutral answer without our internal addresses or a link's token, and webhook senders
still know that they must try again. It behaved well in every case tried, and can be merged. The two notes are small and
older than this branch; the first would make outages easier to explain.

## After the review (main session)
- **A1 fixed:** the reason's code is logged, never the message or the path.
- **A2 fixed:** the gateway's status answer no longer names the services' addresses.
