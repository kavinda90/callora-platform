# CAL-098 and CAL-099 — security review

Branch `cal-098-broken-pages` vs `origin/main` (HEAD 609378e; code b63f06a and 3d1f63f). Reviewer: security-reviewer · 2026-12-25
Plan: `docs/plans/CAL-098-broken-pages.md`. Origin: `docs/reviews/CAL-023-security.md` findings 4 to 8.

**Verdict:** PASS WITH NOTES

The branch adds no security problem, and CAL-099 is fixed. Every record these pages now load is limited to the caller's organisation. Findings 1 and 2 come from this change, are Low and don't block the merge.
Findings 3 to 8 are older backend and frontend problems found on the way. 3 to 6 break tenant isolation or allow internal requests, need backlog items, and should be fixed before go-live.

## Verified by running
The branch's production build ran against a fake API with raw requests. The real Express routers ran against an in-memory database with two organisations, and the real `edge` bundle ran with Prisma and Redis replaced.

| Check | Result |
|---|---|
| 13 crafted IDs (encoded slashes, dots, backslash, `?`, `#`, CRLF, double encoding) on 10 tenant pages and `admin/tenants/[id]` | Next hands the page the ID still encoded, so it stays one path segment. A bare `%2e%2e` answers 404 with no API call. No other route was reached with either token |
| Same ID through `?nxtPid=`, `?id=`, a forged router state or internal Next headers (`/pipeline`) | Ignored |
| 19 GET endpoints behind these pages, own and other organisation's ID | Other organisation: 404, except `followups/pending`, which returns zero counts. `/deals/:id/timeline` is 404 for everyone: no service has it, and the page shows an empty timeline |
| `getSpendCap`, `getAssignedNumber` with `["VICTIMORG"]` | No cookie or a garbage cookie: `null`, no API call. Signed in: the session's own organisation is used |
| Changing the organisation through NextAuth's session update | Ignored |
| POST `/billing/portal`: success, 400, 403, non-JSON, dropped connection, dead session, no session | 303 to Stripe, `/billing?portal=unavailable`, `/session-expired` or `/login`. A forged `Host` changes nothing. GET, HEAD and PUT: 405 |
| Tokens | No tenant, platform or internal token in the pages checked, the server log or a redirect. The browser files contain no `progress/stream`, `EventSource` or internal token name |
| `tsc --noEmit` | 0 errors |

**Admin page.** `admin/tenants/[id]` only sends GETs to `/organizations/<encoded ID>`, and its buttons use the ID the API returned, not the one in the URL.

**Portal.** By reading: the backend requires `ADMIN` (`services/billing-service/src/routes/billing.ts:103-107`) and takes the organisation from the verified token. The route itself doesn't check where the POST came from (confirmed), but NextAuth's cookie is
`SameSite=Lax`, so browsers don't send it with another site's POST. If it were sent, the user would only land on their own portal. The destination comes only from billing-service. A network failure logs the error without a token or address.

**CAL-099.** The organisation is in NextAuth's encrypted cookie and is set only at sign-in from auth-service's answer. It can be out of date after a revocation (the internal routes don't recheck the login), but not chosen by the user.
I listed all exported actions from the build and checked their arguments and paths in the source, not each by running. No other one takes an organisation ID with tenant or internal rights. `platformPost` and `platformPatch` take any path, but need the admin's own cookie, and Next refused a foreign `Origin`.
`updateSpendCapAction` and `unsuspendOrgAction` take an organisation ID by design, with the same cookie. IDs that become paths are finding 3.

## Findings from this change
**1. Low: a refused portal request leaves no trace.** `frontend/src/app/(dashboard)/billing/portal/route.ts:34` treats 400, 402, 403 and 500 the same and logs none of them; only a network error is logged (`:28`). If Stripe or billing-service
breaks, every admin sees "couldn't be opened" and nothing in the frontend log says why. Fix: log the status code only, not the body.

**2. Low: two open campaign tabs nearly use up the user's rate limit.** `frontend/src/components/campaign-refresh.tsx:16` reloads the whole page every 8 seconds. I counted 8 API calls per load of a running campaign, 7 of them under the
120-a-minute limit: about 52 a minute per visible tab. With two visible windows and normal use the API answers 429, and the page then shows "not found" and stops refreshing (CAL-102). The 8 seconds are older, but the page never worked
before. Fix: refresh every 15 to 20 seconds, and do it with CAL-102.

## Older problems, not from this change
**3. Low today: an ID passed to a Server Action can leave `/api`.** Confirmed by running in two halves (built frontend to a fake API, then the same paths on the real `edge` bundle). `frontend/src/lib/api.ts:82` joins the path as text, and `new URL` then resolves `..`. A signed-in user can call `getShadowRun("../../../metrics")` and get
the `edge` container's metrics, or read and raise another organisation's counter at `/internal/rate-limit/<org>/<bucket>`. Caddy exposes neither. On `edge` the metrics hold no customer IDs and nothing reads that counter, and the routes
on `core` and `io` can't be reached this way. Any future route on `edge` outside `/api` would be open too. Pages are safe only because Next leaves the ID encoded. Fix: in `fetchWithAuth` and `platformFetch`, refuse a path whose resolved form leaves
the API prefix or contains a `..` segment. Encoding in each action also works, but page IDs would then be encoded twice unless decoded first. CAL-082 closes the counter route.

**4. Medium: one organisation can change or delete another's sequence steps.** Confirmed by running. `services/notification-service/src/routes/coldEmailSequences.ts:240`, `:256` and `outreachSequences.ts:167`, `:186` check the sequence in the URL, then
update or delete by `stepId` alone. Organisation A sent its own sequence ID with B's step ID and rewrote B's email body and call prompt, then deleted both steps. This works even while B's sequence is running, because only A's status is
checked. The impact is high (B's customers get A's text, or a call with A's prompt), but A needs B's step ID, which is random and which I found no way to obtain. Fix: `updateMany` / `deleteMany` with `{ id: stepId, sequenceId }`, and 404 on a count of 0.

**5. Medium: a deal can show another organisation's contact and user.** Confirmed by running. `services/crm-service/src/routes/deals.ts:50-61` saves `contactId` and `assignedToId` unchecked, and `:37-38` returns the whole contact and the user's name and
email. A created a deal with B's IDs and read B's contact name, phone, email and address. PATCH has the same gap for `assignedToId` (`:84`), and so does `routes/tasks.ts:41`, `:76` (read only). It needs the other organisation's ID. Fix: check that
both belong to the caller's organisation before saving.

**6. Medium: an email campaign can use another organisation's list.** Confirmed by running for the link and the list's name and size. Create checks `listIds`, but PATCH doesn't (`services/notification-service/src/routes/emailMarketing.ts:182`). By reading:
sending collects the members by list ID only (`workers/emailCampaignWorker.ts`, `gatherRecipients`), so A would email B's list and then see the addresses under the campaign's recipients. That breaks consent as well as isolation. Sending is
broken today by CAL-037, so fix this before or with it. Fix: the create check in PATCH too, and `list: { organizationId }` in the worker.

**7. Medium now, High once CAL-037 is fixed: customer webhooks can reach internal services.** `services/crm-service/src/workers/webhookDeliveryWorker.ts:70` follows redirects, and `routes/webhooks.ts:46` checks only for `https`. I ran the worker against an address
that answered 307: it repeated the POST to a second, plain `http` address and saved that answer. `GET /webhooks/:id/deliveries` returns the first 1,000 characters. An organisation's admin could therefore call `http://core:4002/internal/...`, where many routes
need no token (CAL-082), and read the reply. Deliveries aren't queued today (CAL-037, job IDs containing `:`). Fix: `redirect: "manual"`, and refuse private and internal addresses after the DNS lookup, at delivery time.

**8. Low: deleted webhooks, email lists and email campaigns still open by ID.** By reading. `webhooks.ts` `GET /:id`, and `GET /lists/:id` and `GET /campaigns/:id` in `emailMarketing.ts`, don't filter `deletedAt`, and the shared soft-delete filter
(`shared/src/prisma/index.ts:10`) doesn't cover those tables. Only the same organisation sees them. `POST /campaigns/:id/send` has the same gap, so a deleted draft can still be sent. Fix: add `deletedAt: null`.

## Not checked
- The real backend with a real database, Stripe, Caddy and TLS. The in-memory database supports only the filters these routes use.
- No browser was used. The `SameSite` behaviour, the pause while a tab is hidden and the look of the pages were read, or are the developer's own results.
- Some pages answered 500 on the fake API's simplified data (deal, cold-email domain, admin tenant). Their API calls were checked, their normal content was not.
- PAYG customers and the portal (CAL-101) and overdue customers (CAL-071) are already filed and were not looked at again.

## Summary for the human
This is safe to merge. The repaired pages load only the signed-in customer's own records, a crafted address can't make them call anything else, the login token no longer has a way into a URL, and the two lookups that trusted the caller's organisation no
longer do. The two notes are small. The review also found older gaps behind these pages: one customer could edit another's email or call steps, view another's contact, or use another's email list, if they knew a random internal ID, and webhooks could be
pointed at internal services once their queue is repaired. Those should go on the backlog and be fixed before go-live, the last two before or together with CAL-037.
